import { randomBytes, randomUUID } from 'node:crypto';

import { DataSource, EntityManager, QueryRunner } from 'typeorm';

import { TypeOrmCatalogCommerceSnapshotFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-commerce-snapshot.factory';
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

interface PublishedCourseFixture {
  readonly courseId: string;
  readonly moderatorId: string;
  readonly ownerId: string;
  readonly publishedRevisionId: string;
}

describe('Catalog Commerce snapshot Course lock', () => {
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

  it('holds Course lock after a successful snapshot until a production visibility writer commits', async () => {
    const fixture = await publishAcceptedInitial(observer, plan.schemaName, 0);
    const reader = observer.createQueryRunner();
    const writer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    let readerReleased = false;
    let writerTask: Promise<unknown> | undefined;

    await reader.connect();
    await reader.startTransaction();
    await writer.initialize();
    try {
      await expect(readSnapshots(reader, [fixture.courseId])).resolves.toEqual({
        kind: 'SUCCESS',
        snapshots: [
          {
            courseId: fixture.courseId,
            courseRevisionId: fixture.publishedRevisionId,
            priceMinorUnits: 0,
            currencyCode: 'USD',
          },
        ],
      });

      const readerPid = await backendPid(reader);
      const writerTicket = await startWriterTransaction(writer, (manager) =>
        changeVisibility(manager, fixture, 'UNLIST', 1),
      );
      writerTask = writerTicket.promise;
      await expectCourseLockWaiter(
        observer,
        readerPid,
        writerTicket.pid,
        writerTask,
        'Commerce visibility',
      );

      await reader.commitTransaction();
      readerReleased = true;
      await writerTask;

      await expect(
        observer.query(
          `SELECT listing_state, course_version FROM "${plan.schemaName}".catalog_course_public_visibility_states WHERE course_id = $1`,
          [fixture.courseId],
        ),
      ).resolves.toEqual([{ listing_state: 'UNLISTED', course_version: 2 }]);

      await expect(durableSnapshots(observer, fixture.courseId)).resolves.toEqual({
        kind: 'FAILURE',
        reason: 'COURSE_NOT_PURCHASABLE',
        courseId: fixture.courseId,
      });
    } finally {
      if (!readerReleased && reader.isTransactionActive) await reader.rollbackTransaction();
      await reader.release();
      await writerTask?.catch(() => undefined);
      if (writer.isInitialized) await writer.destroy();
    }
  });

  it('holds Course lock after a normal restriction failure until a production restore writer commits', async () => {
    const fixture = await publishAcceptedInitial(observer, plan.schemaName, 0);
    await commitVisibilityChange(observer, fixture, 'RESTRICT_WHOLE_COURSE', 1);
    const reader = observer.createQueryRunner();
    const writer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    let readerReleased = false;
    let writerTask: Promise<unknown> | undefined;

    await reader.connect();
    await reader.startTransaction();
    await writer.initialize();
    try {
      await expect(readSnapshots(reader, [fixture.courseId])).resolves.toEqual({
        kind: 'FAILURE',
        reason: 'COURSE_RESTRICTED',
        courseId: fixture.courseId,
      });

      const readerPid = await backendPid(reader);
      const writerTicket = await startWriterTransaction(writer, (manager) =>
        changeVisibility(manager, fixture, 'RESTORE_RESTRICTION', 2),
      );
      writerTask = writerTicket.promise;
      await expectCourseLockWaiter(
        observer,
        readerPid,
        writerTicket.pid,
        writerTask,
        'Commerce restriction restore',
      );

      await reader.commitTransaction();
      readerReleased = true;
      await writerTask;

      await expect(
        observer.query(
          `SELECT restriction_scope, course_version FROM "${plan.schemaName}".catalog_course_public_visibility_states WHERE course_id = $1`,
          [fixture.courseId],
        ),
      ).resolves.toEqual([{ restriction_scope: 'NONE', course_version: 3 }]);

      await expect(durableSnapshots(observer, fixture.courseId)).resolves.toEqual({
        kind: 'SUCCESS',
        snapshots: [
          {
            courseId: fixture.courseId,
            courseRevisionId: fixture.publishedRevisionId,
            priceMinorUnits: 0,
            currencyCode: 'USD',
          },
        ],
      });
    } finally {
      if (!readerReleased && reader.isTransactionActive) await reader.rollbackTransaction();
      await reader.release();
      await writerTask?.catch(() => undefined);
      if (writer.isInitialized) await writer.destroy();
    }
  });

  it('holds Course lock after a normal unpublished failure until production first publication commits', async () => {
    const accepted = await prepareAcceptedCatalogInitial(observer, plan.schemaName, 0);
    const reader = observer.createQueryRunner();
    const writer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    let readerReleased = false;
    let writerTask: Promise<unknown> | undefined;

    await reader.connect();
    await reader.startTransaction();
    await writer.initialize();
    try {
      await expect(readSnapshots(reader, [accepted.courseId])).resolves.toEqual({
        kind: 'FAILURE',
        reason: 'COURSE_NOT_PURCHASABLE',
        courseId: accepted.courseId,
      });

      const readerPid = await backendPid(reader);
      const writerTicket = await startWriterTransaction(writer, (manager) =>
        publishCatalogInitialWithManager(manager, accepted),
      );
      writerTask = writerTicket.promise;
      await expectCourseLockWaiter(
        observer,
        readerPid,
        writerTicket.pid,
        writerTask,
        'Commerce first publication',
      );

      await reader.commitTransaction();
      readerReleased = true;
      const publishedRevisionId = await writerTask;

      await expect(durableSnapshots(observer, accepted.courseId)).resolves.toEqual({
        kind: 'SUCCESS',
        snapshots: [
          {
            courseId: accepted.courseId,
            courseRevisionId: publishedRevisionId,
            priceMinorUnits: 0,
            currencyCode: 'USD',
          },
        ],
      });
    } finally {
      if (!readerReleased && reader.isTransactionActive) await reader.rollbackTransaction();
      await reader.release();
      await writerTask?.catch(() => undefined);
      if (writer.isInitialized) await writer.destroy();
    }
  });

  it('holds Course lock while production later publication replaces the immutable selected price', async () => {
    const accepted = await prepareAcceptedCatalogLater(observer, plan.schemaName, 100);
    const reader = observer.createQueryRunner();
    const writer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    let readerReleased = false;
    let writerTask: Promise<unknown> | undefined;

    await reader.connect();
    await reader.startTransaction();
    await writer.initialize();
    try {
      await expect(readSnapshots(reader, [accepted.courseId])).resolves.toEqual({
        kind: 'SUCCESS',
        snapshots: [
          {
            courseId: accepted.courseId,
            courseRevisionId: accepted.publishedRevisionId,
            priceMinorUnits: 0,
            currencyCode: 'USD',
          },
        ],
      });

      const readerPid = await backendPid(reader);
      const writerTicket = await startWriterTransaction(writer, (manager) =>
        publishCatalogLaterWithManager(manager, accepted),
      );
      writerTask = writerTicket.promise;
      await expectCourseLockWaiter(
        observer,
        readerPid,
        writerTicket.pid,
        writerTask,
        'Commerce later publication',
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
          [accepted.courseId],
        ),
      ).resolves.toEqual([{ current_published_revision_id: paidRevisionId, price_amount: '100' }]);

      await expect(durableSnapshots(observer, accepted.courseId)).resolves.toEqual({
        kind: 'SUCCESS',
        snapshots: [
          {
            courseId: accepted.courseId,
            courseRevisionId: paidRevisionId,
            priceMinorUnits: 100,
            currencyCode: 'USD',
          },
        ],
      });
    } finally {
      if (!readerReleased && reader.isTransactionActive) await reader.rollbackTransaction();
      await reader.release();
      await writerTask?.catch(() => undefined);
      if (writer.isInitialized) await writer.destroy();
    }
  });
});

async function readSnapshots(runner: QueryRunner, courseIds: readonly string[]): Promise<unknown> {
  return TypeOrmCatalogCommerceSnapshotFactory.withManager(
    runner.manager,
  ).snapshots.lockPurchasableSnapshots({
    actorId: randomUUID(),
    courseIds,
  });
}

async function durableSnapshots(source: DataSource, courseId: string): Promise<unknown> {
  const runner = source.createQueryRunner();
  await runner.connect();
  await runner.startTransaction();
  try {
    const result = await readSnapshots(runner, [courseId]);
    await runner.rollbackTransaction();
    return result;
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
  }
}

async function publishAcceptedInitial(
  source: DataSource,
  schema: string,
  priceAmount: number,
): Promise<PublishedCourseFixture> {
  const prepared = await prepareAcceptedCatalogInitial(source, schema, priceAmount);
  const publishedRevisionId = await publishCatalogInitial(source, prepared);
  return {
    courseId: prepared.courseId,
    moderatorId: prepared.moderatorId,
    ownerId: prepared.ownerId,
    publishedRevisionId,
  };
}

type VisibilityAction = 'RESTRICT_WHOLE_COURSE' | 'RESTORE_RESTRICTION' | 'UNLIST';

async function commitVisibilityChange(
  source: DataSource,
  fixture: PublishedCourseFixture,
  action: VisibilityAction,
  expectedCourseVersion: number,
): Promise<void> {
  const runner = source.createQueryRunner();
  await runner.connect();
  await runner.startTransaction();
  try {
    await changeVisibility(runner.manager, fixture, action, expectedCourseVersion);
    await runner.commitTransaction();
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
  }
}

async function changeVisibility(
  manager: EntityManager,
  fixture: PublishedCourseFixture,
  action: VisibilityAction,
  expectedCourseVersion: number,
): Promise<void> {
  const outcome = await new TypeOrmCatalogPublicVisibilityRepository(manager).change({
    actorId: fixture.ownerId,
    courseId: fixture.courseId,
    action,
    expectedCourseVersion,
    restrictionReason: action === 'RESTRICT_WHOLE_COURSE' ? 'SIGNIFICANT_ERROR' : null,
    affectedStableLessonIds: [],
  });
  if (outcome.kind !== 'visibility_changed')
    throw new Error(`Expected production ${action} visibility transition.`);
}
