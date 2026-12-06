import { randomBytes } from 'node:crypto';

import { DataSource, EntityManager } from 'typeorm';

import { TypeOrmCatalogCommerceSnapshotFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-commerce-snapshot.factory';
import { TypeOrmCatalogPublicVisibilityRepository } from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-catalog-authoring.repository';
import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import {
  allocateLoopbackPort,
  backendPid,
  expectCourseLockWaiter,
  publishCatalogInitial,
  prepareAcceptedCatalogInitial,
  startWriterTransaction,
} from '../fixtures/catalog-publication-lock.fixture';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  IsolatedPostgresPlan,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';

describe('Catalog Commerce historical OrderItem revision lock concurrency', () => {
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

  it('holds the shared Course lock through the outer transaction while a production first visibility writer waits', async () => {
    const prepared = await prepareAcceptedCatalogInitial(observer, plan.schemaName, 999);
    const revisionId = await publishCatalogInitial(observer, prepared);
    const reader = observer.createQueryRunner();
    const writer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    let readerCommitted = false;
    let readerConnected = false;
    let writerTask: Promise<unknown> | undefined;

    try {
      await reader.connect();
      readerConnected = true;
      await reader.startTransaction();
      await writer.initialize();
      await expect(
        TypeOrmCatalogCommerceSnapshotFactory.withManager(
          reader.manager,
        ).historicalOrderSnapshots.lockImmutableOrderSnapshots({
          orderItems: [{ courseId: prepared.courseId, courseRevisionId: revisionId }],
        }),
      ).resolves.toEqual({
        kind: 'LOCKED',
        snapshots: [{ courseId: prepared.courseId, courseRevisionId: revisionId }],
      });

      const ticket = await startWriterTransaction(writer, (manager) =>
        unlistWithProductionWriter(manager, prepared.courseId, prepared.ownerId),
      );
      writerTask = ticket.promise;
      await expectCourseLockWaiter(
        observer,
        await backendPid(reader),
        ticket.pid,
        writerTask,
        'Historical Order snapshot visibility writer',
      );

      await reader.commitTransaction();
      readerCommitted = true;
      await writerTask;
      await expect(
        observer.query(
          `SELECT listing_state FROM "${plan.schemaName}".catalog_course_public_visibility_states WHERE course_id = $1`,
          [prepared.courseId],
        ),
      ).resolves.toEqual([{ listing_state: 'UNLISTED' }]);
    } finally {
      if (!readerCommitted && reader.isTransactionActive) await reader.rollbackTransaction();
      if (readerConnected) await reader.release();
      await writerTask?.catch(() => undefined);
      if (writer.isInitialized) await writer.destroy();
    }
  });

  it('holds the Course lock while the first production restriction event is inserted', async () => {
    const prepared = await prepareAcceptedCatalogInitial(observer, plan.schemaName, 999);
    const revisionId = await publishCatalogInitial(observer, prepared);
    await expect(
      observer.query(
        `SELECT COUNT(*)::integer AS count FROM "${plan.schemaName}".catalog_course_public_visibility_events
          WHERE course_id = $1 AND action = 'RESTRICT_WHOLE_COURSE'`,
        [prepared.courseId],
      ),
    ).resolves.toEqual([{ count: 0 }]);
    const reader = observer.createQueryRunner();
    const writer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    let readerCommitted = false;
    let readerConnected = false;
    let writerTask: Promise<unknown> | undefined;
    try {
      await reader.connect();
      readerConnected = true;
      await reader.startTransaction();
      await writer.initialize();
      await TypeOrmCatalogCommerceSnapshotFactory.withManager(
        reader.manager,
      ).historicalOrderSnapshots.lockImmutableOrderSnapshots({
        orderItems: [{ courseId: prepared.courseId, courseRevisionId: revisionId }],
      });
      const ticket = await startWriterTransaction(writer, (manager) =>
        restrictWithProductionWriter(manager, prepared.courseId, prepared.ownerId),
      );
      writerTask = ticket.promise;
      await expectCourseLockWaiter(
        observer,
        await backendPid(reader),
        ticket.pid,
        writerTask,
        'Historical Order snapshot first restriction writer',
      );
      await reader.commitTransaction();
      readerCommitted = true;
      await writerTask;
      await expect(
        observer.query(
          `SELECT action, after_restriction_scope FROM "${plan.schemaName}".catalog_course_public_visibility_events
            WHERE course_id = $1 AND action = 'RESTRICT_WHOLE_COURSE'`,
          [prepared.courseId],
        ),
      ).resolves.toEqual([
        { action: 'RESTRICT_WHOLE_COURSE', after_restriction_scope: 'WHOLE_COURSE' },
      ]);
    } finally {
      if (!readerCommitted && reader.isTransactionActive) await reader.rollbackTransaction();
      if (readerConnected) await reader.release();
      await writerTask?.catch(() => undefined);
      if (writer.isInitialized) await writer.destroy();
    }
  });
});

async function unlistWithProductionWriter(
  manager: EntityManager,
  courseId: string,
  ownerId: string,
): Promise<void> {
  const outcome = await new TypeOrmCatalogPublicVisibilityRepository(manager).change({
    actorId: ownerId,
    courseId,
    action: 'UNLIST',
    expectedCourseVersion: 1,
    restrictionReason: null,
    affectedStableLessonIds: [],
  });
  if (outcome.kind !== 'visibility_changed')
    throw new Error('Expected production visibility writer to change state.');
}

async function restrictWithProductionWriter(
  manager: EntityManager,
  courseId: string,
  ownerId: string,
): Promise<void> {
  const outcome = await new TypeOrmCatalogPublicVisibilityRepository(manager).change({
    actorId: ownerId,
    courseId,
    action: 'RESTRICT_WHOLE_COURSE',
    expectedCourseVersion: 1,
    restrictionReason: 'SIGNIFICANT_ERROR',
    affectedStableLessonIds: [],
  });
  if (outcome.kind !== 'visibility_changed')
    throw new Error('Expected production first restriction writer to change state.');
}
