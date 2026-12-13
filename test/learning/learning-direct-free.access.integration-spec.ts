import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import request, { type Test } from 'supertest';

import { AppModule } from '../../src/app.module';
import { configureApplication } from '../../src/main';
import type { CatalogReviewClassification } from '../../src/modules/catalog/domain/catalog.types';
import { TypeOrmCatalogAuthoringRepository } from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-catalog-authoring.repository';
import {
  LEARNING_MEDIA_ACCESS_PORT,
  type LearningMediaAccessPort,
} from '../../src/modules/learning/application/interfaces/learning-media-access.port';
import {
  type BindingCourse,
  insertBindingCourse,
  insertMediaAssociation,
  newBindingLesson,
} from '../catalog/catalog-media-binding.fixture';
import {
  prepareAcceptedCatalogInitial,
  publishCatalogInitial,
} from '../fixtures/catalog-publication-lock.fixture';
import { expectReviewProblem, getReview, putReview } from './learning-review.fixture';
import {
  authenticateLearningActor,
  curriculumPath,
  insertIdentity,
  type LearningActor,
  type LearningDatabase,
  progressPath,
  restrictLearningCourse,
  startLearningApplication,
  startLearningDatabase,
  withIdentity,
} from './learning.fixture';

interface Edition {
  readonly id: string;
  readonly ownerId: string;
  readonly moderatorId: string;
  readonly version: number;
  readonly revisionId: string;
  readonly lessonId: string;
}

interface StoredProgress {
  readonly acquired_course_revision_id: string;
  readonly stable_lesson_id: string;
  readonly completed_at: Date | null;
  readonly created_at: Date;
  readonly updated_at: Date;
}

const DIRECT_FREE = '/api/v1/learning/direct-free-acquisitions';
const LEARNING_HISTORY = '/api/v1/learning';

describe('BDF-001 access after direct-free acquisition', () => {
  let database: LearningDatabase;
  let app: INestApplication;

  beforeAll(async () => {
    database = await startLearningDatabase();
    app = await startLearningApplication(database.source, AppModule, configureApplication);
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      jest.restoreAllMocks();
      await database?.close();
    }
  });

  it('DF-AC-04: retains historical access after a price rise and an absent current pointer', async () => {
    await expect(database.source.query('SHOW server_version_num')).resolves.toEqual([
      { server_version_num: '180004' },
    ]);
    const learner = await authenticateLearningActor(app, database.source);
    const outsider = await authenticateLearningActor(app, database.source);
    const media = await publishListedTextCourse();
    const edition = {
      id: media.courseId,
      ownerId: media.ownerId,
      moderatorId: await insertIdentity(database.source.manager, database.schema),
      version: 1,
      revisionId: media.catalogSnapshotId,
      lessonId: media.lesson.stableLessonId,
    };
    const client = request(app.getHttpServer());
    const zero = await client.get(`/api/v1/catalog/${edition.id}`).expect(200);
    expect(zero.body.data.price).toEqual({ amount: 0, currency: 'USD' });
    const key = randomUUID();
    const target = await createAcquisition(learner, edition, key);
    const completedAt = await complete(learner, target, edition.lessonId);
    const expectedMediaContext = {
      enrollmentTarget: target,
      courseId: edition.id,
      acquiredCourseRevisionId: edition.revisionId,
      authorizedContentRevisionId: edition.revisionId,
      stableLessonId: edition.lessonId,
      contentRef: media.lesson.contentRef,
      lessonContentVersion: media.lesson.lessonContentVersion,
      contentKind: 'TEXT',
    };
    const mediaAccess = app.get<LearningMediaAccessPort>(LEARNING_MEDIA_ACCESS_PORT);
    const mediaTarget = { enrollmentTarget: target, stableLessonId: edition.lessonId };
    await expect(mediaAccess.resolve({ ...mediaTarget, actorId: learner.id })).resolves.toEqual({
      kind: 'AUTHORIZED',
      context: expectedMediaContext,
    });
    await expect(mediaAccess.resolve({ ...mediaTarget, actorId: outsider.id })).resolves.toEqual({
      kind: 'DENIED',
      denial: 'TARGET_HIDDEN',
    });

    await publishSuccessor(edition, 'SUBSTANTIAL', 2900, 'Paid later edition');
    const listing = await client.get(`/api/v1/catalog/${edition.id}`).expect(200);
    expect(listing.body.data.price).toEqual({ amount: 2900, currency: 'USD' });
    const priceDenial = await acquire(learner, edition.id, randomUUID()).expect(404);
    expect(priceDenial.body.code).toBe('RESOURCE_NOT_FOUND');
    await expectCurriculum(learner, target, edition, edition);
    await expectProgress(learner, target, edition.lessonId, completedAt);

    // Preserve the published historical snapshot and remove only the current pointer.
    await database.source.query(
      `UPDATE ${database.schema}.catalog_courses
       SET current_published_revision_id = NULL WHERE id = $1`,
      [edition.id],
    );
    await expect(
      database.source.query(
        `SELECT current_published_revision_id FROM ${database.schema}.catalog_courses WHERE id = $1`,
        [edition.id],
      ),
    ).resolves.toEqual([{ current_published_revision_id: null }]);
    const noOffer = await acquire(outsider, edition.id, randomUUID()).expect(404);
    expect(noOffer.body.code).toBe('RESOURCE_NOT_FOUND');
    const replay = await acquire(learner, edition.id, key).expect(200);
    expect(replay.body).toEqual(acquisitionBody(target, edition));
    await expectCurriculum(learner, target, edition, edition);
    await expectProgress(learner, target, edition.lessonId, completedAt);
    await expect(mediaAccess.resolve({ ...mediaTarget, actorId: learner.id })).resolves.toEqual({
      kind: 'AUTHORIZED',
      context: expectedMediaContext,
    });

    const review = await putReview(app, learner, edition.id, { rating: 4, body: null }).expect(200);
    expect(review.body).toEqual({
      data: {
        courseId: edition.id,
        rating: 4,
        body: null,
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
      },
    });
    await getReview(app, learner, edition.id).expect(200, review.body);
    expectReviewProblem(await getReview(app, outsider, edition.id), 'learning_review_not_allowed');
    const history = await withIdentity(
      request(app.getHttpServer()).get(LEARNING_HISTORY),
      learner,
    ).expect(200);
    expect(history.body.data).toEqual([historyItem(target, edition, 'AVAILABLE')]);
    const foreignHistory = await withIdentity(
      request(app.getHttpServer()).get(LEARNING_HISTORY),
      outsider,
    ).expect(200);
    expect(foreignHistory.body.data).toEqual([]);
  });

  it('DF-AC-04: resolves an effective MINOR and keeps a distinct lawful edition free of inherited progress', async () => {
    const learner = await authenticateLearningActor(app, database.source);
    const outsider = await authenticateLearningActor(app, database.source);
    const original = await publishInitial();
    const target = await createAcquisition(learner, original, randomUUID());
    const completedAt = await complete(learner, target, original.lessonId);
    const originalProgress = await readProgress(learner.id);
    expect(originalProgress).toHaveLength(1);
    expect(originalProgress[0]).toMatchObject({
      acquired_course_revision_id: original.revisionId,
      stable_lesson_id: original.lessonId,
      completed_at: new Date(completedAt),
    });
    const minor = await publishSuccessor(original, 'MINOR', 0, 'Renamed by accepted MINOR');
    const effective = await expectCurriculum(learner, target, original, minor);
    expect(effective).toEqual([
      {
        stableLessonId: original.lessonId,
        title: 'Renamed by accepted MINOR',
        position: 0,
        completedAt,
      },
    ]);
    await expectProgress(learner, target, original.lessonId, completedAt);

    const edition = await publishSuccessor(minor, 'SUBSTANTIAL', 0, 'A separate edition');
    const newerTarget = await createAcquisition(learner, edition, randomUUID());
    expect(newerTarget).not.toBe(target);
    expect(await expectCurriculum(learner, target, original, minor)).toEqual(effective);
    const newerLessons = await expectCurriculum(learner, newerTarget, edition, edition);
    expect(newerLessons).toMatchObject([{ stableLessonId: original.lessonId, completedAt: null }]);
    await expectProgress(learner, target, original.lessonId, completedAt);
    await expectProgress(learner, newerTarget, edition.lessonId, null);
    await expect(readProgress(learner.id)).resolves.toEqual(originalProgress);

    const client = request(app.getHttpServer());
    const newerProgress = progressPath(newerTarget, edition.lessonId);
    const hidden = await withIdentity(client.put(newerProgress), outsider)
      .send({ completed: true })
      .expect(404);
    expect(hidden.body.code).toBe('LEARNING_TARGET_NOT_FOUND');
    const restrictionFixture = { ...edition, rootId: edition.revisionId, lessons: [] };
    await database.source.transaction((manager) =>
      restrictLearningCourse(manager, restrictionFixture, [edition.lessonId]),
    );
    const restricted = await withIdentity(client.put(newerProgress), learner)
      .send({ completed: true })
      .expect(403);
    expect(restricted.body.code).toBe('LEARNING_ACCESS_DENIED');
    expect(await expectCurriculum(learner, newerTarget, edition, edition)).toEqual([]);
    await expect(
      app.get<LearningMediaAccessPort>(LEARNING_MEDIA_ACCESS_PORT).resolve({
        actorId: learner.id,
        enrollmentTarget: newerTarget,
        stableLessonId: edition.lessonId,
      }),
    ).resolves.toEqual({ kind: 'DENIED', denial: 'RESTRICTION_DENIED' });

    await database.source.transaction((manager) =>
      restrictLearningCourse(manager, { ...restrictionFixture, version: edition.version + 1 }),
    );
    const wholeCourse = await withIdentity(client.get(curriculumPath(target)), learner).expect(403);
    expect(wholeCourse.body.code).toBe('LEARNING_ACCESS_DENIED');
    expectReviewProblem(await getReview(app, learner, edition.id), 'learning_review_not_allowed');
    await expect(readProgress(learner.id)).resolves.toEqual(originalProgress);
  });

  it('DF-AC-04: exposes original progress on a new lawful same-revision target after historic revocation', async () => {
    const learner = await authenticateLearningActor(app, database.source);
    const edition = await publishInitial();
    const key = randomUUID();
    const target = await createAcquisition(learner, edition, key);
    const completedAt = await complete(learner, target, edition.lessonId);
    const originalProgress = await readProgress(learner.id);
    expect(originalProgress).toEqual([
      {
        acquired_course_revision_id: edition.revisionId,
        stable_lesson_id: edition.lessonId,
        completed_at: new Date(completedAt),
        created_at: expect.any(Date),
        updated_at: expect.any(Date),
      },
    ]);

    // Assemble valid free REVOKED history with all current FK and CHECK constraints enabled.
    const times: readonly { readonly revoked_at: Date }[] = await database.source.query(
      'SELECT clock_timestamp()::timestamptz(3) AS revoked_at',
    );
    const clock = times[0];
    if (clock === undefined) throw new Error('Expected a PostgreSQL revocation timestamp.');
    const revokedAt = clock.revoked_at.toISOString();
    await database.source.query(
      `UPDATE ${database.schema}.learning_enrollments
       SET status = 'REVOKED', revoked_at = $2, updated_at = $2
       WHERE enrollment_id = $1 AND learner_id = $3`,
      [target, revokedAt, learner.id],
    );
    const client = request(app.getHttpServer());
    const revoked = await acquire(learner, edition.id, key).expect(409);
    expect(revoked.body.code).toBe('direct_free_acquisition_revoked');
    const revokedProgress = await withIdentity(
      client.get(progressPath(target, edition.lessonId)),
      learner,
    ).expect(404);
    expect(revokedProgress.body.code).toBe('LEARNING_TARGET_NOT_FOUND');

    const newTarget = await createAcquisition(learner, edition, randomUUID());
    expect(newTarget).not.toBe(target);
    await expectProgress(learner, newTarget, edition.lessonId, completedAt);
    await expectCurriculum(learner, newTarget, edition, edition);
    await expect(readProgress(learner.id)).resolves.toEqual(originalProgress);
    const stillRevoked = await acquire(learner, edition.id, key).expect(409);
    expect(stillRevoked.body.code).toBe('direct_free_acquisition_revoked');
    await withIdentity(client.get(curriculumPath(target)), learner).expect(404);

    // Pin the page order independently of clock precision or adjustments during the test.
    const newUpdatedAt = new Date(clock.revoked_at.getTime() + 1).toISOString();
    await database.source.query(
      `UPDATE ${database.schema}.learning_enrollments
       SET updated_at = $2 WHERE enrollment_id = $1 AND learner_id = $3`,
      [newTarget, newUpdatedAt, learner.id],
    );
    const first = await withIdentity(
      client.get(`${LEARNING_HISTORY}?page=1&limit=1`),
      learner,
    ).expect(200);
    const second = await withIdentity(
      client.get(`${LEARNING_HISTORY}?page=2&limit=1`),
      learner,
    ).expect(200);
    expect(first.body.data).toEqual([
      { ...historyItem(newTarget, edition, 'AVAILABLE'), updatedAt: newUpdatedAt },
    ]);
    expect(second.body.data).toEqual([
      { ...historyItem(target, edition, 'REVOKED'), updatedAt: revokedAt },
    ]);
    expect(first.body.meta).toEqual({
      currentPage: 1,
      itemsPerPage: 1,
      totalItems: 2,
      totalPages: 2,
    });
    expect(second.body.meta).toEqual({
      currentPage: 2,
      itemsPerPage: 1,
      totalItems: 2,
      totalPages: 2,
    });
    expect(first.body.links.next).toContain('page=2');
    expect(second.body.links.previous).toContain('page=1');
    await expect(
      database.source.query(
        `SELECT enrollment_id, status, direct_free_origin_key, revoked_at,
              revocation_source_order_id, revocation_source_event_id
       FROM ${database.schema}.learning_enrollments WHERE enrollment_id = $1`,
        [target],
      ),
    ).resolves.toEqual([
      {
        enrollment_id: target,
        status: 'REVOKED',
        direct_free_origin_key: key,
        revoked_at: new Date(revokedAt),
        revocation_source_order_id: null,
        revocation_source_event_id: null,
      },
    ]);
  });

  function acquire(actor: LearningActor, courseId: string, key: string): Test {
    return withIdentity(request(app.getHttpServer()).post(DIRECT_FREE), actor)
      .set('Idempotency-Key', key)
      .send({ courseId });
  }

  async function createAcquisition(
    actor: LearningActor,
    edition: Edition,
    key: string,
  ): Promise<string> {
    const result = await acquire(actor, edition.id, key);
    expect(result.status).toBe(201);
    const target: unknown = result.body.data?.enrollmentTarget;
    if (typeof target !== 'string') throw new Error('Expected a direct-free enrollment target.');
    expect(result.body).toEqual(acquisitionBody(target, edition));
    return target;
  }

  async function expectCurriculum(
    actor: LearningActor,
    target: string,
    acquired: Edition,
    authorized: Edition,
  ): Promise<unknown> {
    const response = await withIdentity(
      request(app.getHttpServer()).get(curriculumPath(target)),
      actor,
    ).expect(200);
    expect(response.body.data).toMatchObject({
      enrollmentTarget: target,
      courseId: acquired.id,
      acquiredCourseRevisionId: acquired.revisionId,
      authorizedContentRevisionId: authorized.revisionId,
    });
    return response.body.data.lessons;
  }

  async function complete(actor: LearningActor, target: string, lessonId: string): Promise<string> {
    const response = await withIdentity(
      request(app.getHttpServer()).put(progressPath(target, lessonId)),
      actor,
    )
      .send({ completed: true })
      .expect(200);
    const timestamp: unknown = response.body.data.completedAt;
    if (typeof timestamp !== 'string')
      throw new Error('Expected a persisted completion timestamp.');
    return timestamp;
  }

  async function expectProgress(
    actor: LearningActor,
    target: string,
    lessonId: string,
    completedAt: string | null,
  ): Promise<void> {
    await withIdentity(
      request(app.getHttpServer()).get(progressPath(target, lessonId)),
      actor,
    ).expect(200, { data: { enrollmentTarget: target, stableLessonId: lessonId, completedAt } });
  }

  async function readProgress(learnerId: string): Promise<readonly StoredProgress[]> {
    return database.source.query(
      `SELECT acquired_course_revision_id, stable_lesson_id, completed_at, created_at, updated_at
       FROM ${database.schema}.learning_lesson_progress WHERE learner_id = $1
       ORDER BY acquired_course_revision_id, stable_lesson_id`,
      [learnerId],
    );
  }

  async function publishListedTextCourse(): Promise<BindingCourse> {
    const { source, schema } = database;
    const course = await insertBindingCourse(database, [newBindingLesson('TEXT')]);
    await source.transaction(async (manager) => {
      await insertMediaAssociation(database, course, course.lesson, manager);
      await manager.query(
        `INSERT INTO ${schema}.catalog_course_public_listings (course_id, publication_history_id)
         SELECT course_id, id FROM ${schema}.catalog_course_publication_history
         WHERE course_id = $1 AND published_revision_id = $2`,
        [course.courseId, course.catalogSnapshotId],
      );
      await manager.query(
        `INSERT INTO ${schema}.catalog_course_public_visibility_states
           (course_id, listing_state, listing_reason, restriction_scope, restriction_reason,
            course_version, marker_history_id, source_kind)
         SELECT course_id, 'LISTED', 'NONE', 'NONE', 'NONE', 1, publication_history_id, 'INITIAL_MARKER'
         FROM ${schema}.catalog_course_public_listings WHERE course_id = $1`,
        [course.courseId],
      );
    });
    return course;
  }

  async function publishInitial(): Promise<Edition> {
    const course = await prepareAcceptedCatalogInitial(
      database.source,
      database.schema.slice(1, -1),
      0,
    );
    const revisionId = await publishCatalogInitial(database.source, course);
    const lessons: readonly { readonly stable_lesson_id: string }[] = await database.source.query(
      `SELECT stable_lesson_id FROM ${database.schema}.catalog_course_revision_lessons
       WHERE course_revision_id = $1`,
      [revisionId],
    );
    const lesson = lessons[0];
    if (lesson === undefined) throw new Error('Expected a published stable lesson.');
    return {
      ...course,
      id: course.courseId,
      version: 1,
      revisionId,
      lessonId: lesson.stable_lesson_id,
    };
  }

  async function publishSuccessor(
    base: Edition,
    classification: CatalogReviewClassification,
    priceAmount: number,
    title: string,
  ): Promise<Edition> {
    return database.source.transaction(async (manager) => {
      const authoring = new TypeOrmCatalogAuthoringRepository(manager);
      const next = await authoring.requestLater({
        actorId: base.ownerId,
        courseId: base.id,
        basePublishedRevisionId: base.revisionId,
        snapshot: {
          title,
          description: null,
          priceAmount,
          priceCurrency: 'USD',
          lessons: [{ stableLessonId: base.lessonId, title, order: 0, contentProvenanceId: null }],
        },
      });
      if (next.kind !== 'requested')
        throw new Error(`Expected successor request, got ${next.kind}.`);
      const requested = { courseId: base.id, revisionId: next.revision.revisionId };
      const submitted = await authoring.submitLater({ ...requested, actorId: base.ownerId });
      if (submitted.kind !== 'submitted')
        throw new Error(`Expected submission, got ${submitted.kind}.`);
      const reviewed = await authoring.reviewLater({
        ...requested,
        actorId: base.moderatorId,
        decision: 'ACCEPT',
        resolvedClassification: classification,
        reason: null,
      });
      if (reviewed.kind !== 'reviewed')
        throw new Error(`Expected acceptance, got ${reviewed.kind}.`);
      const published = await authoring.publishLater({
        ...requested,
        actorId: base.moderatorId,
        expectedCourseVersion: base.version,
      });
      if (published.kind !== 'published')
        throw new Error(`Expected publication, got ${published.kind}.`);
      return {
        ...base,
        revisionId: published.publication.publishedRevisionId,
        version: published.publication.courseVersion,
      };
    });
  }
});

function acquisitionBody(target: string, edition: Edition): unknown {
  return {
    data: {
      enrollmentTarget: target,
      courseId: edition.id,
      acquiredCourseRevisionId: edition.revisionId,
      outcome: 'CREATED',
    },
  };
}

type HistoryState = 'AVAILABLE' | 'REVOKED';

interface HistoryExpectation {
  readonly enrollmentTarget: string;
  readonly courseId: string;
  readonly acquiredCourseRevisionId: string;
  readonly authorizedContentRevisionId: string;
  readonly accessState: HistoryState;
  readonly restrictionNotice: null;
  readonly updatedAt: unknown;
}

function historyItem(
  target: string,
  edition: Edition,
  accessState: HistoryState,
): HistoryExpectation {
  return {
    enrollmentTarget: target,
    courseId: edition.id,
    acquiredCourseRevisionId: edition.revisionId,
    authorizedContentRevisionId: edition.revisionId,
    accessState,
    restrictionNotice: null,
    updatedAt: expect.any(String),
  };
}
