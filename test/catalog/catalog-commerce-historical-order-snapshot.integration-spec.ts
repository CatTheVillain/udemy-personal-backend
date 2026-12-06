import { randomBytes, randomUUID } from 'node:crypto';

import { DataSource, QueryRunner } from 'typeorm';

import {
  CatalogHistoricalOrderSnapshotInvariantError,
  CatalogHistoricalOrderSnapshotUnavailableError,
} from '../../src/modules/catalog/application/contracts/catalog-commerce-snapshot.contracts';
import { TypeOrmCatalogAuthoringRepository } from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-catalog-authoring.repository';
import { TypeOrmCatalogCommerceSnapshotFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-commerce-snapshot.factory';
import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import {
  allocateLoopbackPort,
  prepareAcceptedCatalogInitial,
  prepareAcceptedCatalogLater,
  publishCatalogInitial,
  publishCatalogLaterWithManager,
} from '../fixtures/catalog-publication-lock.fixture';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  IsolatedPostgresPlan,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';

interface PublishedRevisionFixture {
  readonly courseId: string;
  readonly moderatorId: string;
  readonly ownerId: string;
  readonly revisionId: string;
}

describe('Catalog Commerce historical OrderItem revision lock', () => {
  let cleanup: (() => Promise<void>) | undefined;
  let plan: IsolatedPostgresPlan;
  let source: DataSource;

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
    source = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await source.initialize();
  });

  afterAll(async () => {
    try {
      if (source?.isInitialized) await source.destroy();
    } finally {
      await cleanup?.();
    }
  });

  it('returns an empty locked identity set without querying Catalog', async () => {
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const query = jest.spyOn(runner, 'query');
      await expect(lockHistorical(runner, [])).resolves.toEqual({ kind: 'LOCKED', snapshots: [] });
      expect(query).not.toHaveBeenCalled();
      query.mockRestore();
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('locks an ACCEPTED historically published revision although the current pointer is null, returning only canonical identities', async () => {
    const { fixture } = await publishMinorThenRollback(source, plan.schemaName);
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.query(
        `UPDATE "${plan.schemaName}".catalog_courses SET current_published_revision_id = NULL, course_version = course_version + 10 WHERE id = $1`,
        [fixture.courseId],
      );

      await expect(
        runner.query(
          `SELECT transition_kind FROM "${plan.schemaName}".catalog_course_publication_history
            WHERE course_id = $1 AND published_revision_id = $2 ORDER BY course_version`,
          [fixture.courseId, fixture.revisionId],
        ),
      ).resolves.toEqual([
        { transition_kind: 'FIRST_PUBLICATION' },
        { transition_kind: 'ROLLBACK' },
      ]);

      await expect(
        lockHistorical(runner, [
          { courseId: fixture.courseId, courseRevisionId: fixture.revisionId },
        ]),
      ).resolves.toEqual({
        kind: 'LOCKED',
        snapshots: [{ courseId: fixture.courseId, courseRevisionId: fixture.revisionId }],
      });
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('deduplicates exact pairs, sorts identities, and validates the full batch before querying', async () => {
    const first = await publishCourse(source, plan.schemaName);
    const second = await publishCourse(source, plan.schemaName);
    const ordered = [first, second].sort((left, right) =>
      left.courseId.localeCompare(right.courseId),
    );
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await expect(
        lockHistorical(runner, [
          { courseId: second.courseId, courseRevisionId: second.revisionId },
          { courseId: first.courseId, courseRevisionId: first.revisionId },
          {
            courseId: first.courseId.toUpperCase(),
            courseRevisionId: first.revisionId.toUpperCase(),
          },
        ]),
      ).resolves.toEqual({
        kind: 'LOCKED',
        snapshots: ordered.map((fixture) => ({
          courseId: fixture.courseId,
          courseRevisionId: fixture.revisionId,
        })),
      });

      const query = jest.spyOn(runner, 'query');
      await expectInvariantFailure(
        lockHistorical(runner, [
          { courseId: first.courseId, courseRevisionId: first.revisionId },
          { courseId: 'not-a-uuid', courseRevisionId: second.revisionId },
        ]),
      );
      expect(query).not.toHaveBeenCalled();
      query.mockRestore();
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('retains the exact Course, revision, and historical-publication locks through the caller transaction', async () => {
    const fixture = await publishCourse(source, plan.schemaName);
    const reader = source.createQueryRunner();
    await reader.connect();
    await reader.startTransaction();
    try {
      await lockHistorical(reader, [
        { courseId: fixture.courseId, courseRevisionId: fixture.revisionId },
      ]);
      await expectNowaitBlocked(
        plan,
        `SELECT id FROM "${plan.schemaName}".catalog_courses WHERE id = $1 FOR UPDATE NOWAIT`,
        [fixture.courseId],
      );
      await expectNowaitBlocked(
        plan,
        `SELECT id FROM "${plan.schemaName}".catalog_course_revisions WHERE id = $1 FOR UPDATE NOWAIT`,
        [fixture.revisionId],
      );
      await expectNowaitBlocked(
        plan,
        `SELECT id FROM "${plan.schemaName}".catalog_course_publication_history
          WHERE course_id = $1 AND published_revision_id = $2 FOR UPDATE NOWAIT`,
        [fixture.courseId, fixture.revisionId],
      );
    } finally {
      await reader.rollbackTransaction();
      await reader.release();
    }
  });

  it('keeps distinct historically published revisions of one Course, sorted after duplicate removal, under one Course lock', async () => {
    const { fixture, minorRevisionId } = await publishMinorThenRollback(source, plan.schemaName);
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const query = jest.spyOn(runner, 'query');
      const orderedRevisionIds = [fixture.revisionId, minorRevisionId].sort();
      await expect(
        lockHistorical(runner, [
          { courseId: fixture.courseId, courseRevisionId: minorRevisionId },
          { courseId: fixture.courseId, courseRevisionId: fixture.revisionId },
          {
            courseId: fixture.courseId.toUpperCase(),
            courseRevisionId: minorRevisionId.toUpperCase(),
          },
        ]),
      ).resolves.toEqual({
        kind: 'LOCKED',
        snapshots: orderedRevisionIds.map((courseRevisionId) => ({
          courseId: fixture.courseId,
          courseRevisionId,
        })),
      });
      expect(
        query.mock.calls.filter(
          ([statement]) =>
            typeof statement === 'string' &&
            /catalog_courses/.test(statement) &&
            /for update/i.test(statement),
        ),
      ).toHaveLength(1);
      query.mockRestore();
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('fails closed on non-ACCEPTED, cross-Course, and missing historical provenance without returning a partial result', async () => {
    const fixture = await publishCourse(source, plan.schemaName);
    const other = await publishCourse(source, plan.schemaName);
    const acceptedButUnpublished = await prepareAcceptedCatalogLater(source, plan.schemaName, 999);
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.query(
        `UPDATE "${plan.schemaName}".catalog_course_revisions SET lifecycle = 'DRAFT' WHERE id = $1`,
        [fixture.revisionId],
      );
      await expectInvariantFailure(
        lockHistorical(runner, [
          { courseId: other.courseId, courseRevisionId: other.revisionId },
          { courseId: fixture.courseId, courseRevisionId: fixture.revisionId },
        ]),
      );

      await runner.query(
        `UPDATE "${plan.schemaName}".catalog_course_revisions SET lifecycle = 'ACCEPTED' WHERE id = $1`,
        [fixture.revisionId],
      );
      await expectInvariantFailure(
        lockHistorical(runner, [
          { courseId: other.courseId, courseRevisionId: fixture.revisionId },
        ]),
      );
      await expectInvariantFailure(
        lockHistorical(runner, [{ courseId: fixture.courseId, courseRevisionId: randomUUID() }]),
      );
      await expectInvariantFailure(
        lockHistorical(runner, [
          {
            courseId: acceptedButUnpublished.courseId,
            courseRevisionId: acceptedButUnpublished.revisionId,
          },
        ]),
      );
      await expectInvariantFailure(
        lockHistorical(runner, [{ courseId: randomUUID(), courseRevisionId: fixture.revisionId }]),
      );
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('leaves complete outer rollback to the caller after an invariant failure', async () => {
    const fixture = await publishCourse(source, plan.schemaName);
    const probeId = randomUUID();
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.query(
        `INSERT INTO "${plan.schemaName}".identity_users
          (id, normalized_email, password_hash, created_at, updated_at)
         VALUES ($1, $2, 'test-hash', clock_timestamp(), clock_timestamp())`,
        [probeId, `historical-invariant-${probeId}@example.test`],
      );
      await expectInvariantFailure(
        lockHistorical(runner, [{ courseId: fixture.courseId, courseRevisionId: randomUUID() }]),
      );
      await runner.rollbackTransaction();
      await expect(
        source.query(`SELECT id FROM "${plan.schemaName}".identity_users WHERE id = $1`, [probeId]),
      ).resolves.toEqual([]);
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('sanitizes unexpected persistence failure and leaves complete outer rollback to the caller', async () => {
    const fixture = await publishCourse(source, plan.schemaName);
    const probeId = randomUUID();
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.query(
        `INSERT INTO "${plan.schemaName}".identity_users (id, normalized_email, password_hash, created_at, updated_at)
         VALUES ($1, $2, 'test-hash', clock_timestamp(), clock_timestamp())`,
        [probeId, `historical-probe-${probeId}@example.test`],
      );
      await runner.query(
        `ALTER TABLE "${plan.schemaName}".catalog_course_publication_history RENAME TO catalog_course_publication_history_faulted`,
      );
      await expectUnavailableFailure(
        lockHistorical(runner, [
          { courseId: fixture.courseId, courseRevisionId: fixture.revisionId },
        ]),
      );
      await runner.rollbackTransaction();
      await expect(
        source.query(`SELECT id FROM "${plan.schemaName}".identity_users WHERE id = $1`, [probeId]),
      ).resolves.toEqual([]);
      await expect(
        source.query(`SELECT to_regclass($1) AS table_name`, [
          `${plan.schemaName}.catalog_course_publication_history`,
        ]),
      ).resolves.toEqual([{ table_name: `${plan.schemaName}.catalog_course_publication_history` }]);
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });
});

async function lockHistorical(
  runner: QueryRunner,
  orderItems: readonly { readonly courseId: string; readonly courseRevisionId: string }[],
): Promise<unknown> {
  return TypeOrmCatalogCommerceSnapshotFactory.withManager(
    runner.manager,
  ).historicalOrderSnapshots.lockImmutableOrderSnapshots({ orderItems });
}

async function expectInvariantFailure(operation: Promise<unknown>): Promise<void> {
  let failure: unknown;
  try {
    await operation;
  } catch (error: unknown) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(CatalogHistoricalOrderSnapshotInvariantError);
  expect(failure).not.toHaveProperty('cause');
}

async function expectUnavailableFailure(operation: Promise<unknown>): Promise<void> {
  let failure: unknown;
  try {
    await operation;
  } catch (error: unknown) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(CatalogHistoricalOrderSnapshotUnavailableError);
  expect(failure).not.toHaveProperty('cause');
}

async function publishCourse(
  source: DataSource,
  schema: string,
): Promise<PublishedRevisionFixture> {
  const prepared = await prepareAcceptedCatalogInitial(source, schema, 999);
  const revisionId = await publishCatalogInitial(source, prepared);
  return {
    courseId: prepared.courseId,
    moderatorId: prepared.moderatorId,
    ownerId: prepared.ownerId,
    revisionId,
  };
}

async function publishMinorThenRollback(
  source: DataSource,
  schema: string,
): Promise<{ readonly fixture: PublishedRevisionFixture; readonly minorRevisionId: string }> {
  const accepted = await prepareAcceptedCatalogLater(source, schema, 1999);
  const runner = source.createQueryRunner();
  await runner.connect();
  await runner.startTransaction();
  try {
    const repository = new TypeOrmCatalogAuthoringRepository(runner.manager);
    await publishCatalogLaterWithManager(runner.manager, accepted);
    if (
      (
        await repository.rollbackMinor({
          actorId: accepted.moderatorId,
          courseId: accepted.courseId,
          revisionId: accepted.revisionId,
          expectedCourseVersion: 2,
          reason: 'Historical Order snapshot proof.',
        })
      ).kind !== 'rolled_back'
    )
      throw new Error('Expected MINOR rollback.');
    await runner.commitTransaction();
    return {
      fixture: {
        courseId: accepted.courseId,
        moderatorId: accepted.moderatorId,
        ownerId: accepted.ownerId,
        revisionId: accepted.publishedRevisionId,
      },
      minorRevisionId: accepted.revisionId,
    };
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
  }
}

async function expectNowaitBlocked(
  plan: IsolatedPostgresPlan,
  statement: string,
  parameters: string[],
): Promise<void> {
  const probe = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
  const runner = probe.createQueryRunner();
  await probe.initialize();
  await runner.connect();
  await runner.startTransaction();
  try {
    await expect(runner.query(statement, parameters)).rejects.toMatchObject({ code: '55P03' });
  } finally {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    await runner.release();
    await probe.destroy();
  }
}
