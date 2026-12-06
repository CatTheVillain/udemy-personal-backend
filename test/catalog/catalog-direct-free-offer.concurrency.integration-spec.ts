import { randomBytes, randomUUID } from 'node:crypto';

import { DataSource, EntityManager } from 'typeorm';

import { TypeOrmCatalogLearningSnapshotFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-learning-snapshot.factory';
import { TypeOrmCatalogPublicVisibilityRepository } from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-catalog-authoring.repository';
import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import {
  allocateLoopbackPort,
  backendPid,
  expectCourseLockWaiter,
  prepareAcceptedCatalogInitial,
  prepareAcceptedCatalogLater,
  publishCatalogInitial,
  publishCatalogInitialWithManager,
  publishCatalogLaterWithManager,
  startWriterTransaction,
} from '../fixtures/catalog-publication-lock.fixture';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  IsolatedPostgresPlan,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';

interface CourseFixture {
  readonly courseId: string;
  readonly ownerId: string;
  readonly revisionId: string;
}

describe('Catalog direct free offer Course lock', () => {
  let cleanup: (() => Promise<void>) | undefined;
  let observer: DataSource;
  let plan: IsolatedPostgresPlan;

  beforeAll(async () => {
    plan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(
        randomBytes(32).toString('hex'),
        await allocateLoopbackPort(),
      ),
    );
    const run = await startIsolatedPostgres(plan);
    cleanup = (): Promise<void> => run.cleanup();
    await run.migrate({ createDataSource: createIdentityDataSource });
    observer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await observer.initialize();
  });

  afterAll(async () => {
    try {
      if (observer?.isInitialized) await observer.destroy();
    } finally {
      await cleanup?.();
    }
  });

  it('holds the same Course lock across current free-offer selection and the production visibility writer', async () => {
    const initial = await prepareAcceptedCatalogInitial(observer, plan.schemaName, 0);
    const revisionId = await publishCatalogInitial(observer, initial);
    const fixture: CourseFixture = {
      courseId: initial.courseId,
      ownerId: initial.ownerId,
      revisionId,
    };
    const reader = observer.createQueryRunner();
    const writer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    let writerTask: Promise<string> | undefined;
    let readerReleased = false;

    await reader.connect();
    await reader.startTransaction();
    await writer.initialize();
    try {
      await expect(
        TypeOrmCatalogLearningSnapshotFactory.withManager(reader.manager).directFreeOffer.resolve({
          learnerId: randomUUID(),
          courseId: fixture.courseId,
        }),
      ).resolves.toEqual({
        kind: 'OFFER',
        courseId: fixture.courseId,
        acquiredCourseRevisionId: fixture.revisionId,
      });

      const readerPid = await backendPid(reader);
      const writerTicket = await startWriterTransaction(writer, (manager) =>
        unlistWithProductionWriter(manager, fixture),
      );
      writerTask = writerTicket.promise;
      await expectCourseLockWaiter(
        observer,
        readerPid,
        writerTicket.pid,
        writerTask,
        'Direct free visibility',
      );

      await reader.commitTransaction();
      readerReleased = true;
      await writerTask;

      await expect(
        observer.query(
          `SELECT listing_state FROM "${plan.schemaName}".catalog_course_public_visibility_states WHERE course_id = $1`,
          [fixture.courseId],
        ),
      ).resolves.toEqual([{ listing_state: 'UNLISTED' }]);

      const durableReader = observer.createQueryRunner();
      await durableReader.connect();
      await durableReader.startTransaction();
      try {
        await expect(
          TypeOrmCatalogLearningSnapshotFactory.withManager(
            durableReader.manager,
          ).directFreeOffer.resolve({
            learnerId: randomUUID(),
            courseId: fixture.courseId,
          }),
        ).resolves.toEqual({ kind: 'NO_OFFER' });
      } finally {
        await durableReader.rollbackTransaction();
        await durableReader.release();
      }
    } finally {
      if (!readerReleased && reader.isTransactionActive) await reader.rollbackTransaction();
      await reader.release();
      await writerTask?.catch(() => undefined);
      if (writer.isInitialized) await writer.destroy();
    }
  });

  it('holds the Course lock through unavailable visibility facts until the first visibility-state writer completes', async () => {
    const fixture = await prepareAcceptedCatalogInitial(observer, plan.schemaName, 0);
    const reader = observer.createQueryRunner();
    const writer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    let writerTask: Promise<string> | undefined;
    let readerReleased = false;

    await reader.connect();
    await reader.startTransaction();
    await writer.initialize();
    try {
      await expect(
        TypeOrmCatalogLearningSnapshotFactory.withManager(reader.manager).directFreeOffer.resolve({
          learnerId: randomUUID(),
          courseId: fixture.courseId,
        }),
      ).resolves.toEqual({
        kind: 'NO_OFFER',
      });

      const readerPid = await backendPid(reader);
      const writerTicket = await startWriterTransaction(writer, (manager) =>
        publishCatalogInitialWithManager(manager, fixture),
      );
      writerTask = writerTicket.promise;
      await expectCourseLockWaiter(
        observer,
        readerPid,
        writerTicket.pid,
        writerTask,
        'Direct free first publication',
      );

      await reader.commitTransaction();
      readerReleased = true;
      const publishedRevisionId = await writerTask;

      await expect(
        observer.query(
          `SELECT listing_state, restriction_scope, source_kind FROM "${plan.schemaName}".catalog_course_public_visibility_states WHERE course_id = $1`,
          [fixture.courseId],
        ),
      ).resolves.toEqual([
        { listing_state: 'LISTED', restriction_scope: 'NONE', source_kind: 'INITIAL_MARKER' },
      ]);
      await expect(
        observer.query(
          `SELECT current_published_revision_id FROM "${plan.schemaName}".catalog_courses WHERE id = $1`,
          [fixture.courseId],
        ),
      ).resolves.toEqual([{ current_published_revision_id: publishedRevisionId }]);
    } finally {
      if (!readerReleased && reader.isTransactionActive) await reader.rollbackTransaction();
      await reader.release();
      await writerTask?.catch(() => undefined);
      if (writer.isInitialized) await writer.destroy();
    }
  });

  it('holds the Course lock while the production later-publication writer replaces a free revision with a paid revision', async () => {
    const fixture = await prepareAcceptedCatalogLater(observer, plan.schemaName, 100);
    const reader = observer.createQueryRunner();
    const writer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    let writerTask: Promise<string> | undefined;
    let readerReleased = false;

    await reader.connect();
    await reader.startTransaction();
    await writer.initialize();
    try {
      await expect(
        TypeOrmCatalogLearningSnapshotFactory.withManager(reader.manager).directFreeOffer.resolve({
          learnerId: randomUUID(),
          courseId: fixture.courseId,
        }),
      ).resolves.toEqual({
        kind: 'OFFER',
        courseId: fixture.courseId,
        acquiredCourseRevisionId: fixture.publishedRevisionId,
      });

      const readerPid = await backendPid(reader);
      const writerTicket = await startWriterTransaction(writer, (manager) =>
        publishCatalogLaterWithManager(manager, fixture),
      );
      writerTask = writerTicket.promise;
      await expectCourseLockWaiter(
        observer,
        readerPid,
        writerTicket.pid,
        writerTask,
        'Direct free later publication',
      );

      await reader.commitTransaction();
      readerReleased = true;
      const paidRevisionId = await writerTask;

      await expect(
        observer.query(
          `SELECT course.current_published_revision_id, revision.price_amount
             FROM "${plan.schemaName}".catalog_courses course
             JOIN "${plan.schemaName}".catalog_course_revisions revision
               ON revision.id = course.current_published_revision_id
            WHERE course.id = $1`,
          [fixture.courseId],
        ),
      ).resolves.toEqual([{ current_published_revision_id: paidRevisionId, price_amount: '100' }]);

      const durableReader = observer.createQueryRunner();
      await durableReader.connect();
      await durableReader.startTransaction();
      try {
        await expect(
          TypeOrmCatalogLearningSnapshotFactory.withManager(
            durableReader.manager,
          ).directFreeOffer.resolve({
            learnerId: randomUUID(),
            courseId: fixture.courseId,
          }),
        ).resolves.toEqual({ kind: 'NO_OFFER' });
      } finally {
        await durableReader.rollbackTransaction();
        await durableReader.release();
      }

      const stalePointerProbe = observer.createQueryRunner();
      await stalePointerProbe.connect();
      await stalePointerProbe.startTransaction();
      try {
        await stalePointerProbe.query(
          `UPDATE "${plan.schemaName}".catalog_courses SET current_published_revision_id = $2 WHERE id = $1`,
          [fixture.courseId, fixture.publishedRevisionId],
        );
        await expect(
          stalePointerProbe.query(
            `SELECT published_revision_id FROM "${plan.schemaName}".catalog_course_publication_history
              WHERE course_id = $1 ORDER BY course_version DESC LIMIT 1`,
            [fixture.courseId],
          ),
        ).resolves.toEqual([{ published_revision_id: paidRevisionId }]);
        await expect(
          TypeOrmCatalogLearningSnapshotFactory.withManager(
            stalePointerProbe.manager,
          ).directFreeOffer.resolve({ learnerId: randomUUID(), courseId: fixture.courseId }),
        ).resolves.toEqual({ kind: 'NO_OFFER' });
      } finally {
        await stalePointerProbe.rollbackTransaction();
        await stalePointerProbe.release();
      }
    } finally {
      if (!readerReleased && reader.isTransactionActive) await reader.rollbackTransaction();
      await reader.release();
      await writerTask?.catch(() => undefined);
      if (writer.isInitialized) await writer.destroy();
    }
  });
});

async function unlistWithProductionWriter(
  manager: EntityManager,
  fixture: CourseFixture,
): Promise<string> {
  const outcome = await new TypeOrmCatalogPublicVisibilityRepository(manager).change({
    actorId: fixture.ownerId,
    courseId: fixture.courseId,
    action: 'UNLIST',
    expectedCourseVersion: 1,
    restrictionReason: null,
    affectedStableLessonIds: [],
  });
  if (outcome.kind !== 'visibility_changed')
    throw new Error('Expected production visibility transition.');
  return outcome.kind;
}
