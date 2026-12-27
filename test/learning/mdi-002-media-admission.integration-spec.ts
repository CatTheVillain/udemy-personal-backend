import { randomUUID } from 'node:crypto';

import { type INestApplication, Module } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { TypeOrmCatalogMediaBindingFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-media-binding.factory';
import { IdentityDatabaseModule } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database.module';
import {
  LEARNING_PROTECTED_LESSON_DELIVERY_PORT,
  type LearningProtectedLessonDeliveryPort,
} from '../../src/modules/learning/application/interfaces/learning-protected-lesson-delivery.port';
import { LearningCapturedAcquisitionScopeFactory } from '../../src/modules/learning/infrastructure/persistence/learning-captured-acquisition-scope.factory';
import { LearningProtectedLessonDeliveryInfrastructureModule } from '../../src/modules/learning/infrastructure/persistence/learning-protected-lesson-delivery-infrastructure.module';
import { insertMediaAssociation, newBindingLesson } from '../catalog/catalog-media-binding.fixture';
import { backendPid } from '../fixtures/catalog-publication-lock.fixture';
import { completePreparation } from './learning-media-access-p7.fixture';
import {
  captureFor,
  expectDatabaseBlock,
  type FixtureCourse,
  insertIdentity,
  publishInitialFixture,
  publishLaterFixture,
  type LearningDatabase,
  startLearningApplication,
  startLearningDatabase,
} from './learning.fixture';

@Module({ imports: [IdentityDatabaseModule, LearningProtectedLessonDeliveryInfrastructureModule] })
class ProtectedLessonDeliveryTestModule {}

describe('MDI-002 protected lesson admission', () => {
  let app: INestApplication;
  let database: LearningDatabase;
  let delivery: LearningProtectedLessonDeliveryPort;

  beforeAll(async () => {
    database = await startLearningDatabase();
    app = await startLearningApplication(database.source, ProtectedLessonDeliveryTestModule);
    delivery = app.get<LearningProtectedLessonDeliveryPort>(
      LEARNING_PROTECTED_LESSON_DELIVERY_PORT,
    );
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      await database?.close();
    }
  });

  it('uses the private Catalog-attested tuple and returns the canonical TEXT AST only to the enrolled actor', async () => {
    const fixture = await makeFixture();

    await expect(
      delivery.admit({
        actorId: fixture.actorId,
        enrollmentTarget: fixture.enrollmentTarget,
        stableLessonId: fixture.lessonId,
      }),
    ).resolves.toMatchObject({
      kind: 'ADMITTED',
      descriptor: {
        enrollmentTarget: fixture.enrollmentTarget,
        courseId: fixture.course.id,
        acquiredCourseRevisionId: fixture.course.revisionId,
        authorizedContentRevisionId: fixture.course.revisionId,
        stableLessonId: fixture.lessonId,
        contentProvenanceId: fixture.provenance,
        contentRef: fixture.contentRef,
        contentKind: 'TEXT',
        lessonContentVersion: 0,
        media: {
          kind: 'READY_TEXT',
          document: {
            blocks: [{ kind: 'paragraph', children: [{ kind: 'text', value: 'Lesson' }] }],
          },
        },
      },
    });

    await expect(
      delivery.admit({
        actorId: randomUUID(),
        enrollmentTarget: fixture.enrollmentTarget,
        stableLessonId: fixture.lessonId,
      }),
    ).resolves.toEqual({ kind: 'DENIED', denial: 'TARGET_HIDDEN' });
  });

  it('does not substitute a neighboring lesson or caller-supplied provenance when the exact tuple is absent', async () => {
    const fixture = await makeFixture();

    await expect(
      delivery.admit({
        actorId: fixture.actorId,
        enrollmentTarget: fixture.enrollmentTarget,
        stableLessonId: randomUUID(),
      }),
    ).resolves.toEqual({ kind: 'DENIED', denial: 'MEMBERSHIP_DENIED' });
  });

  it('lets a concurrent revoke win the enrollment lock before the admission read-start decision', async () => {
    const fixture = await makeFixture();
    const revoker = database.source.createQueryRunner();
    let admission: Promise<unknown> | undefined;
    try {
      await revoker.connect();
      await revoker.startTransaction();
      const revokerPid = await backendPid(revoker);
      await revoker.manager.query(
        `SELECT enrollment_id FROM ${database.schema}.learning_enrollments WHERE enrollment_id = $1 FOR UPDATE`,
        [fixture.enrollmentTarget],
      );
      admission = delivery.admit({
        actorId: fixture.actorId,
        enrollmentTarget: fixture.enrollmentTarget,
        stableLessonId: fixture.lessonId,
      });
      await expectDatabaseBlock(app.get(DataSource), null, revokerPid, /^select/u);
      await revoker.manager.query(
        `UPDATE ${database.schema}.learning_enrollments
         SET status = 'REVOKED', revoked_at = clock_timestamp(),
             revocation_source_order_id = captured_order_id, revocation_source_event_id = $2
         WHERE enrollment_id = $1`,
        [fixture.enrollmentTarget, randomUUID()],
      );
      await revoker.commitTransaction();
      await expect(admission).resolves.toEqual({ kind: 'DENIED', denial: 'TARGET_HIDDEN' });
    } finally {
      if (revoker.isTransactionActive) await revoker.rollbackTransaction();
      if (!revoker.isReleased) await revoker.release();
      await Promise.allSettled([admission]);
    }
  });

  it('uses the prepared selected-MINOR Catalog revision, while a fresh read after revoke stays denied', async () => {
    const fixture = await makeFixture({ bindInitial: false });
    const selected = await publishLaterFixture(
      database.source,
      fixture.course,
      'MINOR',
      fixture.course.lessons,
    );
    const binding = {
      ...newBindingLesson('TEXT'),
      stableLessonId: fixture.lessonId,
      contentProvenanceId: fixture.provenance,
    };
    await insertMediaAssociation(
      database,
      {
        courseId: selected.id,
        ownerId: selected.ownerId,
        catalogSnapshotId: selected.revisionId,
        lesson: binding,
      },
      binding,
    );
    await completePreparation(database, selected);

    await expect(
      delivery.admit({
        actorId: fixture.actorId,
        enrollmentTarget: fixture.enrollmentTarget,
        stableLessonId: fixture.lessonId,
      }),
    ).resolves.toMatchObject({
      kind: 'ADMITTED',
      descriptor: {
        acquiredCourseRevisionId: fixture.course.revisionId,
        authorizedContentRevisionId: selected.revisionId,
        contentRef: binding.contentRef,
      },
    });

    await database.source.query(
      `UPDATE ${database.schema}.learning_enrollments
       SET status = 'REVOKED', revoked_at = clock_timestamp(),
           revocation_source_order_id = captured_order_id, revocation_source_event_id = $2
       WHERE enrollment_id = $1`,
      [fixture.enrollmentTarget, randomUUID()],
    );
    await expect(
      delivery.admit({
        actorId: fixture.actorId,
        enrollmentTarget: fixture.enrollmentTarget,
        stableLessonId: fixture.lessonId,
      }),
    ).resolves.toEqual({ kind: 'DENIED', denial: 'TARGET_HIDDEN' });
  });

  async function makeFixture(options: { readonly bindInitial?: boolean } = {}): Promise<{
    readonly actorId: string;
    readonly enrollmentTarget: string;
    readonly course: FixtureCourse;
    readonly lessonId: string;
    readonly provenance: string;
    readonly contentRef: string;
  }> {
    const lessonId = randomUUID();
    const provenance = `mdi-002:${randomUUID()}`;
    const course = await publishInitialFixture(database.source, [
      { id: lessonId, title: 'Protected text', order: 0, provenance },
    ]);
    const binding = {
      ...newBindingLesson('TEXT'),
      stableLessonId: lessonId,
      contentProvenanceId: provenance,
    };
    if (options.bindInitial !== false) {
      await insertMediaAssociation(
        database,
        {
          courseId: course.id,
          ownerId: course.ownerId,
          catalogSnapshotId: course.revisionId,
          lesson: binding,
        },
        binding,
      );
      await database.source.transaction((manager) =>
        TypeOrmCatalogMediaBindingFactory.withManager(manager).sealService.sealForAcquisition({
          catalogSnapshotId: course.revisionId,
        }),
      );
    }
    const actorId = await insertIdentity(database.source.manager, database.schema);
    const enrollment = await database.source.transaction((manager) =>
      LearningCapturedAcquisitionScopeFactory.withManager({
        manager,
      }).scope.grantCapturedAcquisition.grantCapturedAcquisition(captureFor(actorId, course)),
    );
    if (enrollment.outcome !== 'CREATED') throw new Error('Expected an enrolled learner fixture.');
    return {
      actorId,
      enrollmentTarget: enrollment.enrollmentId,
      course,
      lessonId,
      provenance,
      contentRef: binding.contentRef,
    };
  }
});
