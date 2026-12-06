import { randomBytes, randomUUID } from 'node:crypto';

import { DataSource, EntityManager } from 'typeorm';

import {
  CatalogLearningCourseLockUnavailableError,
  CatalogLearningCourseMissingError,
} from '../../src/modules/catalog/application/contracts/catalog-learning-course-lock.contracts';
import { TypeOrmCatalogLearningSnapshotFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-learning-snapshot.factory';
import { TypeOrmCatalogPublicVisibilityRepository } from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-catalog-authoring.repository';
import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import {
  allocateLoopbackPort,
  backendPid,
  expectCourseLockWaiter,
  prepareAcceptedCatalogInitial,
  publishCatalogInitial,
  publishCatalogInitialWithManager,
  startWriterTransaction,
} from '../fixtures/catalog-publication-lock.fixture';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  IsolatedPostgresPlan,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';

describe('Catalog Learning Course lock', () => {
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
      await observer?.destroy();
    } finally {
      await cleanup?.();
    }
  });

  it('returns the manager-bound Course projection and blocks production first publication', async () => {
    const fixture = await prepareAcceptedCatalogInitial(observer, plan.schemaName, 0);
    const reader = observer.createQueryRunner();
    const writer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    let committed = false;
    let writerTask: Promise<unknown> | undefined;
    await reader.connect();
    await reader.startTransaction();
    await writer.initialize();
    try {
      await expect(
        TypeOrmCatalogLearningSnapshotFactory.withManager(reader.manager).courseLock.lock({
          courseId: fixture.courseId,
        }),
      ).resolves.toEqual({ courseId: fixture.courseId, courseOwnerId: fixture.ownerId });
      const ticket = await startWriterTransaction(writer, (manager) =>
        publishCatalogInitialWithManager(manager, fixture),
      );
      writerTask = ticket.promise;
      await expectCourseLockWaiter(
        observer,
        await backendPid(reader),
        ticket.pid,
        writerTask,
        'Course lock first publication',
      );
      await reader.commitTransaction();
      committed = true;
      await writerTask;
      await expect(
        observer.query(
          `SELECT course.current_published_revision_id, state.restriction_scope
             FROM "${plan.schemaName}".catalog_courses course
             JOIN "${plan.schemaName}".catalog_course_public_visibility_states state
               ON state.course_id = course.id
            WHERE course.id = $1`,
          [fixture.courseId],
        ),
      ).resolves.toEqual([
        { current_published_revision_id: fixture.revisionId, restriction_scope: 'NONE' },
      ]);
    } finally {
      if (!committed && reader.isTransactionActive) await reader.rollbackTransaction();
      await reader.release();
      await writerTask?.catch(() => undefined);
      if (writer.isInitialized) await writer.destroy();
    }
  });

  it('blocks the production first whole-Course restriction writer', async () => {
    const fixture = await prepareAcceptedCatalogInitial(observer, plan.schemaName, 0);
    await publishCatalogInitial(observer, fixture);
    const reader = observer.createQueryRunner();
    const writer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    let committed = false;
    let writerTask: Promise<unknown> | undefined;
    await reader.connect();
    await reader.startTransaction();
    await writer.initialize();
    try {
      await TypeOrmCatalogLearningSnapshotFactory.withManager(reader.manager).courseLock.lock({
        courseId: fixture.courseId,
      });
      const ticket = await startWriterTransaction(writer, (manager) =>
        restrictWholeCourse(manager, fixture.courseId, fixture.ownerId),
      );
      writerTask = ticket.promise;
      await expectCourseLockWaiter(
        observer,
        await backendPid(reader),
        ticket.pid,
        writerTask,
        'Course lock first restriction',
      );
      await reader.commitTransaction();
      committed = true;
      await writerTask;
      await expect(
        observer.query(
          `SELECT action, after_restriction_scope FROM "${plan.schemaName}".catalog_course_public_visibility_events WHERE course_id = $1`,
          [fixture.courseId],
        ),
      ).resolves.toEqual([
        { action: 'RESTRICT_WHOLE_COURSE', after_restriction_scope: 'WHOLE_COURSE' },
      ]);
    } finally {
      if (!committed && reader.isTransactionActive) await reader.rollbackTransaction();
      await reader.release();
      await writerTask?.catch(() => undefined);
      if (writer.isInitialized) await writer.destroy();
    }
  });

  it('waits behind FOR KEY SHARE, proving SELECT FOR UPDATE strength', async () => {
    const fixture = await prepareAcceptedCatalogInitial(observer, plan.schemaName, 0);
    const holder = observer.createQueryRunner();
    const locker = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    let released = false;
    let lockTask: Promise<unknown> | undefined;
    await holder.connect();
    await holder.startTransaction();
    await locker.initialize();
    try {
      await holder.query(
        `SELECT id FROM "${plan.schemaName}".catalog_courses WHERE id = $1 FOR KEY SHARE`,
        [fixture.courseId],
      );
      const ticket = await startWriterTransaction(locker, (manager) =>
        TypeOrmCatalogLearningSnapshotFactory.withManager(manager).courseLock.lock({
          courseId: fixture.courseId,
        }),
      );
      lockTask = ticket.promise;
      await expectCourseLockWaiter(
        observer,
        await backendPid(holder),
        ticket.pid,
        lockTask,
        'Course lock after FOR KEY SHARE',
      );
      await holder.commitTransaction();
      released = true;
      await expect(lockTask).resolves.toEqual({
        courseId: fixture.courseId,
        courseOwnerId: fixture.ownerId,
      });
    } finally {
      if (!released && holder.isTransactionActive) await holder.rollbackTransaction();
      await holder.release();
      await lockTask?.catch(() => undefined);
      if (locker.isInitialized) await locker.destroy();
    }
  });

  it('lets Missing and Unavailable escape caller transactions and rolls markers back', async () => {
    const missingId = randomUUID();
    const missingMarker = randomUUID();
    const missingTransaction = observer.transaction(async (manager) => {
      await insertMarker(manager, plan.schemaName, missingMarker);
      await TypeOrmCatalogLearningSnapshotFactory.withManager(manager).courseLock.lock({
        courseId: missingId,
      });
    });
    await expect(missingTransaction).rejects.toBeInstanceOf(CatalogLearningCourseMissingError);
    await expect(missingTransaction).rejects.toMatchObject({
      name: 'CatalogLearningCourseMissingError',
      code: 'catalog_learning_course_missing',
      courseId: missingId,
    } satisfies Partial<CatalogLearningCourseMissingError>);
    await expect(markerRows(missingMarker)).resolves.toEqual([]);

    const unavailableMarker = randomUUID();
    const unavailableTransaction = observer.transaction(async (manager) => {
      await insertMarker(manager, plan.schemaName, unavailableMarker);
      await manager.query(
        `ALTER TABLE "${plan.schemaName}".catalog_courses RENAME TO catalog_courses_faulted`,
      );
      await TypeOrmCatalogLearningSnapshotFactory.withManager(manager).courseLock.lock({
        courseId: randomUUID(),
      });
    });
    await expect(unavailableTransaction).rejects.toBeInstanceOf(
      CatalogLearningCourseLockUnavailableError,
    );
    await expect(unavailableTransaction).rejects.toMatchObject({
      name: 'CatalogLearningCourseLockUnavailableError',
      code: 'catalog_learning_course_lock_unavailable',
      message: 'Catalog Learning course lock is unavailable.',
    } satisfies Partial<CatalogLearningCourseLockUnavailableError>);
    await expect(unavailableTransaction).rejects.not.toHaveProperty('cause');
    await expect(markerRows(unavailableMarker)).resolves.toEqual([]);
    await expect(
      observer.query(`SELECT to_regclass($1) AS table_name`, [
        `${plan.schemaName}.catalog_courses`,
      ]),
    ).resolves.toEqual([{ table_name: `${plan.schemaName}.catalog_courses` }]);
  });

  it('rejects a global manager lock attempt without exposing its cause', async () => {
    const fixture = await prepareAcceptedCatalogInitial(observer, plan.schemaName, 0);
    const operation = TypeOrmCatalogLearningSnapshotFactory.withManager(
      observer.manager,
    ).courseLock.lock({ courseId: fixture.courseId });

    await expect(operation).rejects.toBeInstanceOf(CatalogLearningCourseLockUnavailableError);
    await expect(operation).rejects.toMatchObject({
      name: 'CatalogLearningCourseLockUnavailableError',
      code: 'catalog_learning_course_lock_unavailable',
    } satisfies Partial<CatalogLearningCourseLockUnavailableError>);
    await expect(operation).rejects.not.toHaveProperty('cause');
  });

  async function markerRows(id: string): Promise<unknown> {
    return observer.query(`SELECT id FROM "${plan.schemaName}".identity_users WHERE id = $1`, [id]);
  }
});

async function insertMarker(manager: EntityManager, schema: string, id: string): Promise<void> {
  await manager.query(
    `INSERT INTO "${schema}".identity_users (id, normalized_email, password_hash, created_at, updated_at)
     VALUES ($1, $2, 'test-hash', clock_timestamp(), clock_timestamp())`,
    [id, `course-lock-marker-${id}@example.test`],
  );
}

async function restrictWholeCourse(
  manager: EntityManager,
  courseId: string,
  actorId: string,
): Promise<void> {
  const result = await new TypeOrmCatalogPublicVisibilityRepository(manager).change({
    actorId,
    courseId,
    action: 'RESTRICT_WHOLE_COURSE',
    expectedCourseVersion: 1,
    restrictionReason: 'SIGNIFICANT_ERROR',
    affectedStableLessonIds: [],
  });
  if (result.kind !== 'visibility_changed') throw new Error('Expected restriction writer result.');
}
