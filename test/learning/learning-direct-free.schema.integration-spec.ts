import { randomUUID } from 'node:crypto';

import { type DataSource, type EntityManager } from 'typeorm';

import {
  DIRECT_FREE_MIGRATION_TIMESTAMP,
  DIRECT_FREE_REQUEST_TABLE,
  freeEnrollment,
  insertEnrollment,
  insertFreePair,
  insertRequest,
  paidEnrollment,
  requestFor,
  type EnrollmentRecord,
  type EnrollmentScope,
  type RequestRecord,
} from './learning-direct-free.schema.fixture';
import {
  insertIdentity,
  publishInitialFixture,
  publishLaterFixture,
  releaseLearningRunner,
  startLearningDatabase,
  startLearningDatabaseAtDirectFreeMigration,
  type LearningDatabase,
} from './learning.fixture';

const EXACT_TARGET_FK = 'fk_learning_df_request_exact_target';
const CREATED_ORIGIN_FK = 'fk_learning_df_request_created_origin';
const COMPLETION_FK = 'fk_learning_enrollment_df_created_request';

describe('Learning Direct Free PostgreSQL migration', () => {
  it('DF-AC-02/05: down and re-upgrade preserve preexisting paid-only rows and constraints', async () => {
    const database = await startLearningDatabaseAtDirectFreeMigration();
    const { source, schema } = database;
    try {
      await expectLatestMigration(database);
      await source.undoLastMigration();
      await expect(requestRelation(database)).resolves.toEqual([{ relation: null }]);
      const predecessorSchema = await enrollmentConstraints(database);

      const scope = await createScope(database);
      const active = paidEnrollment(scope);
      const revoked = paidEnrollment(scope, true);
      await insertEnrollment(source.manager, schema, active);
      await insertEnrollment(source.manager, schema, revoked);
      const previousRows = await enrollmentRowsWithoutOrigin(database, scope.learnerId);
      expect(previousRows).toHaveLength(2);

      await expect(source.runMigrations()).resolves.toEqual([
        expect.objectContaining({ timestamp: DIRECT_FREE_MIGRATION_TIMESTAMP }),
      ]);
      await expectLatestMigration(database);
      await expect(enrollmentRowsWithoutOrigin(database, scope.learnerId)).resolves.toEqual(
        previousRows,
      );
      await expect(
        source.query(
          `SELECT direct_free_origin_key FROM ${schema}.learning_enrollments WHERE learner_id = $1`,
          [scope.learnerId],
        ),
      ).resolves.toEqual([{ direct_free_origin_key: null }, { direct_free_origin_key: null }]);

      await source.undoLastMigration();
      await expect(requestRelation(database)).resolves.toEqual([{ relation: null }]);
      await expect(enrollmentConstraints(database)).resolves.toEqual(predecessorSchema);
      await expect(enrollmentRowsWithoutOrigin(database, scope.learnerId)).resolves.toEqual(
        previousRows,
      );
      await expect(
        source.query(`SELECT direct_free_origin_key FROM ${schema}.learning_enrollments`),
      ).rejects.toMatchObject({ driverError: { code: '42703' } });
    } finally {
      await database.close();
    }
  });
});

describe('Learning Direct Free PostgreSQL constraints', () => {
  let database: LearningDatabase;

  beforeAll(async () => {
    database = await startLearningDatabase();
  });

  afterAll(async () => {
    await database?.close();
  });

  it.each(['paid', 'already-paired free'])(
    'DF-AC-02/05: false CREATED rejects at INSERT for a valid exact %s target that allows ALREADY_ENROLLED',
    async (origin) => {
      const { source, schema } = database;
      const scope = await createScope(database);
      const target = origin === 'paid' ? paidEnrollment(scope) : freeEnrollment(scope);
      if (target.originKey === null) {
        await insertEnrollment(source.manager, schema, target);
      } else {
        await source.transaction((manager) => insertFreePair(manager, schema, target));
      }
      const invalid = requestFor(target, randomUUID(), 'CREATED');
      const writer = source.createQueryRunner();
      try {
        await writer.startTransaction();
        // This promise only performs INSERT. A deferrable or missing reverse FK cannot pass it.
        await expect(insertRequest(writer.manager, schema, invalid)).rejects.toMatchObject({
          driverError: { code: '23503', constraint: CREATED_ORIGIN_FK },
        });
        await writer.rollbackTransaction();
        await expect(freshRequests(database, writer.manager, scope.learnerId)).resolves.toEqual(
          target.originKey === null
            ? []
            : [storedRequest(requestFor(target, target.originKey, 'CREATED'))],
        );
      } finally {
        await releaseLearningRunner(writer);
      }

      const already = { ...invalid, outcome: 'ALREADY_ENROLLED' };
      const previousEnrollments = await enrollmentRowsWithoutOrigin(database, scope.learnerId);
      await insertRequest(source.manager, schema, already);
      await expect(requests(source.manager, schema, scope.learnerId)).resolves.toEqual(
        expect.arrayContaining([storedRequest(already)]),
      );
      await expect(requests(source.manager, schema, scope.learnerId)).resolves.toHaveLength(
        target.originKey === null ? 1 : 2,
      );
      await expect(enrollmentRowsWithoutOrigin(database, scope.learnerId)).resolves.toEqual(
        previousEnrollments,
      );
      await expect(
        source.query(
          `SELECT direct_free_origin_key FROM ${schema}.learning_enrollments WHERE enrollment_id = $1`,
          [target.enrollmentId],
        ),
      ).resolves.toEqual([{ direct_free_origin_key: target.originKey }]);
    },
  );

  it('DF-AC-02/05: ALREADY_ENROLLED reaches the immediate exact-target FK and cannot use null binding fields', async () => {
    const { source, schema } = database;
    const requestTable = `${schema}.${DIRECT_FREE_REQUEST_TABLE}`;
    await expect(
      source.query(
        `SELECT condeferrable, condeferred FROM pg_constraint
         WHERE conrelid = $1::regclass AND conname = $2`,
        [requestTable, EXACT_TARGET_FK],
      ),
    ).resolves.toEqual([{ condeferrable: false, condeferred: false }]);
    await expect(
      source.query(
        `SELECT attname, attgenerated FROM pg_attribute
         WHERE attrelid = $1::regclass AND attname IN ('created_enrollment_id', 'created_origin_key')
         ORDER BY attname`,
        [requestTable],
      ),
    ).resolves.toEqual([
      { attname: 'created_enrollment_id', attgenerated: 's' },
      { attname: 'created_origin_key', attgenerated: 's' },
    ]);
    const initial = await publishInitialFixture(source, []);
    const later = await publishLaterFixture(source, initial, 'ADDITIVE', []);
    const otherCourse = await publishInitialFixture(source, []);
    const learnerId = await insertIdentity(source.manager, schema);
    const otherLearner = await insertIdentity(source.manager, schema);
    const paid = paidEnrollment({
      learnerId,
      courseId: initial.id,
      revisionId: initial.revisionId,
    });
    await insertEnrollment(source.manager, schema, paid);
    const already = requestFor(paid, randomUUID(), 'ALREADY_ENROLLED');

    for (const mismatch of [
      { learnerId: otherLearner },
      { courseId: otherCourse.id, revisionId: otherCourse.revisionId },
      { revisionId: later.revisionId },
      { enrollmentId: randomUUID() },
    ]) {
      await expect(
        insertRequest(source.manager, schema, { ...already, ...mismatch }),
      ).rejects.toMatchObject({ driverError: { code: '23503', constraint: EXACT_TARGET_FK } });
    }
    for (const binding of [
      'learnerId',
      'key',
      'courseId',
      'revisionId',
      'enrollmentId',
      'outcome',
    ] as const) {
      await expect(
        insertRequest(source.manager, schema, { ...already, [binding]: null }),
      ).rejects.toMatchObject({ driverError: { code: '23502' } });
    }
    await expect(
      insertRequest(source.manager, schema, { ...already, outcome: 'PENDING' }),
    ).rejects.toMatchObject({ driverError: { code: '23514' } });
    await expect(requests(source.manager, schema, learnerId)).resolves.toEqual([]);
    await insertRequest(source.manager, schema, already);
    await expect(requests(source.manager, schema, learnerId)).resolves.toEqual([
      storedRequest(already),
    ]);
  });

  it('DF-AC-02/05: closes both paid and free source/revocation tuples while preserving paid multiplicity', async () => {
    const { source, schema } = database;
    const scope = await createScope(database);
    const paid = paidEnrollment(scope);
    const revokedPaid = paidEnrollment(scope, true);
    const free = freeEnrollment(scope);
    const revokedFree = freeEnrollment(scope, true);
    const invalid: readonly EnrollmentRecord[] = [
      { ...paid, orderId: null },
      { ...paid, attemptId: null },
      { ...paid, capturedAt: null },
      { ...paid, revocationOrderId: revokedPaid.revocationOrderId },
      { ...paid, revocationEventId: revokedPaid.revocationEventId },
      { ...paid, revokedAt: revokedPaid.revokedAt },
      { ...revokedPaid, revocationOrderId: null },
      { ...revokedPaid, revocationEventId: null },
      { ...revokedPaid, revokedAt: null },
      { ...free, originKey: null },
      { ...free, orderId: paid.orderId },
      { ...free, attemptId: paid.attemptId },
      { ...free, capturedAt: paid.capturedAt },
      { ...free, revocationOrderId: revokedPaid.revocationOrderId },
      { ...free, revocationEventId: revokedPaid.revocationEventId },
      { ...free, revokedAt: revokedFree.revokedAt },
      { ...revokedFree, revocationOrderId: revokedPaid.revocationOrderId },
      { ...revokedFree, revocationEventId: revokedPaid.revocationEventId },
      { ...revokedFree, revokedAt: null },
      { ...free, status: 'PENDING' },
    ];
    for (const candidate of invalid) {
      await expect(insertEnrollment(source.manager, schema, candidate)).rejects.toMatchObject({
        driverError: { code: '23514' },
      });
    }
    await expect(enrollmentRowsWithoutOrigin(database, scope.learnerId)).resolves.toEqual([]);

    await insertEnrollment(source.manager, schema, paid);
    await insertEnrollment(source.manager, schema, paidEnrollment(scope));
    await insertEnrollment(source.manager, schema, revokedPaid);
    await source.transaction(async (manager) => {
      await insertFreePair(manager, schema, free);
      await insertFreePair(manager, schema, revokedFree);
    });
    await expect(enrollmentRowsWithoutOrigin(database, scope.learnerId)).resolves.toHaveLength(5);
    await expect(
      insertEnrollment(source.manager, schema, freeEnrollment(scope)),
    ).rejects.toMatchObject({
      driverError: { code: '23505' },
    });
    await expect(enrollmentRowsWithoutOrigin(database, scope.learnerId)).resolves.toHaveLength(5);
    await expect(requests(source.manager, schema, scope.learnerId)).resolves.toHaveLength(2);
  });

  it('DF-AC-02/05: a terminal result and its free creation origin cannot be rewritten', async () => {
    const { source, schema } = database;
    const scope = await createScope(database);
    const target = freeEnrollment(scope);
    const otherTarget = paidEnrollment(scope);
    await source.transaction((manager) => insertFreePair(manager, schema, target));
    await insertEnrollment(source.manager, schema, otherTarget);
    const already = requestFor(target, randomUUID(), 'ALREADY_ENROLLED');
    await insertRequest(source.manager, schema, already);
    // The paid row is also eligible for ALREADY, so the exact-target FK cannot reject this rewrite.
    await insertRequest(
      source.manager,
      schema,
      requestFor(otherTarget, randomUUID(), 'ALREADY_ENROLLED'),
    );
    const table = `${schema}.${DIRECT_FREE_REQUEST_TABLE}`;
    const previousRequests = await requests(source.manager, schema, scope.learnerId);
    expect(previousRequests).toHaveLength(3);

    // This ALREADY row has no inbound completion FK. Its own immutability must block deletion.
    await expect(
      source.query(
        `UPDATE ${table} SET idempotency_key = $3 WHERE learner_id = $1 AND idempotency_key = $2`,
        [scope.learnerId, already.key, randomUUID()],
      ),
    ).rejects.toMatchObject({ driverError: { code: '23514' } });
    await expect(
      source.query(
        `UPDATE ${table} SET enrollment_id = $3 WHERE learner_id = $1 AND idempotency_key = $2`,
        [scope.learnerId, already.key, otherTarget.enrollmentId],
      ),
    ).rejects.toMatchObject({ driverError: { code: '23514' } });
    await expect(
      source.query(`DELETE FROM ${table} WHERE learner_id = $1 AND idempotency_key = $2`, [
        scope.learnerId,
        already.key,
      ]),
    ).rejects.toMatchObject({ driverError: { code: '23514' } });
    await expect(
      source.query(
        `UPDATE ${schema}.learning_enrollments SET direct_free_origin_key = $2 WHERE enrollment_id = $1`,
        [target.enrollmentId, already.key],
      ),
    ).rejects.toMatchObject({ driverError: { code: '23514' } });
    await expect(
      source.query(
        `SELECT direct_free_origin_key FROM ${schema}.learning_enrollments WHERE enrollment_id = $1`,
        [target.enrollmentId],
      ),
    ).resolves.toEqual([{ direct_free_origin_key: target.originKey }]);
    await expect(requests(source.manager, schema, scope.learnerId)).resolves.toEqual(
      previousRequests,
    );
  });

  it.each(['missing request', 'ALREADY_ENROLLED'])(
    'DF-AC-02/05: outer COMMIT with %s rejects deferred completion and rolls back every write',
    async (completion) => {
      const { source, schema } = database;
      const scope = await createScope(database);
      const orphan = freeEnrollment(scope);
      const unrelatedPaid = paidEnrollment(scope);
      const writer = source.createQueryRunner();
      const countEnrollments = `SELECT count(*)::int AS count FROM ${schema}.learning_enrollments WHERE learner_id = $1`;
      try {
        await writer.startTransaction();
        await insertEnrollment(writer.manager, schema, orphan);
        await insertEnrollment(writer.manager, schema, unrelatedPaid);
        if (completion === 'ALREADY_ENROLLED') {
          await insertRequest(
            writer.manager,
            schema,
            requestFor(orphan, orphan.originKey, completion),
          );
          await expect(requests(writer.manager, schema, scope.learnerId)).resolves.toHaveLength(1);
        }
        await expect(writer.query(countEnrollments, [scope.learnerId])).resolves.toEqual([
          { count: 2 },
        ]);
        await expect(writer.commitTransaction()).rejects.toMatchObject({
          driverError: { code: '23503', constraint: COMPLETION_FK },
        });

        const reader = source.createQueryRunner();
        try {
          await reader.connect();
          await expectSeparateBackends(writer.manager, reader.manager);
          await expect(reader.query(countEnrollments, [scope.learnerId])).resolves.toEqual([
            { count: 0 },
          ]);
          await expect(requests(reader.manager, schema, scope.learnerId)).resolves.toEqual([]);
        } finally {
          await reader.release();
        }
      } finally {
        await releaseLearningRunner(writer);
      }
    },
  );
});

describe('Learning Direct Free history-preserving down', () => {
  it.each(['paid result only', 'revoked free history only'])(
    'DF-AC-02/05: populated down rejects and preserves %s',
    async (history) => {
      const database = await startLearningDatabaseAtDirectFreeMigration();
      const { source, schema } = database;
      try {
        await expectLatestMigration(database);
        const scope = await createScope(database);
        if (history === 'paid result only') {
          const paid = paidEnrollment(scope);
          await insertEnrollment(source.manager, schema, paid);
          await insertRequest(
            source.manager,
            schema,
            requestFor(paid, randomUUID(), 'ALREADY_ENROLLED'),
          );
        } else {
          const historical = freeEnrollment(scope, true);
          await source.transaction((manager) => insertFreePair(manager, schema, historical));
        }
        const enrollments = `SELECT * FROM ${schema}.learning_enrollments ORDER BY enrollment_id`;
        const results = `SELECT * FROM ${schema}.${DIRECT_FREE_REQUEST_TABLE} ORDER BY idempotency_key`;
        const beforeEnrollments = await source.query(enrollments);
        const beforeRequests = await source.query(results);
        const beforeConstraints = await enrollmentConstraints(database);
        expect(beforeEnrollments).toHaveLength(1);
        expect(beforeRequests).toHaveLength(1);

        await expect(source.undoLastMigration()).rejects.toMatchObject({
          driverError: { code: 'P0001' },
        });
        await expectLatestMigration(database);
        await expect(enrollmentConstraints(database)).resolves.toEqual(beforeConstraints);
        await expect(source.query(enrollments)).resolves.toEqual(beforeEnrollments);
        await expect(source.query(results)).resolves.toEqual(beforeRequests);
      } finally {
        await database.close();
      }
    },
  );
});

async function createScope(database: LearningDatabase): Promise<EnrollmentScope> {
  const { source, schema } = database;
  const course = await publishInitialFixture(source, []);
  return {
    learnerId: await insertIdentity(source.manager, schema),
    courseId: course.id,
    revisionId: course.revisionId,
  };
}

async function expectLatestMigration(database: LearningDatabase): Promise<void> {
  await expect(
    database.source.query(
      `SELECT timestamp FROM ${database.schema}.migrations ORDER BY id DESC LIMIT 1`,
    ),
  ).resolves.toEqual([{ timestamp: String(DIRECT_FREE_MIGRATION_TIMESTAMP) }]);
}

async function requestRelation(database: LearningDatabase): Promise<unknown> {
  const relation = `${database.schema}.${DIRECT_FREE_REQUEST_TABLE}`;
  return database.source.query('SELECT to_regclass($1) AS relation', [relation]);
}

async function enrollmentConstraints(database: LearningDatabase): Promise<unknown> {
  return database.source.query(
    `SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
     WHERE conrelid = $1::regclass ORDER BY conname`,
    [`${database.schema}.learning_enrollments`],
  );
}

async function enrollmentRowsWithoutOrigin(
  database: LearningDatabase,
  learnerId: string,
): Promise<unknown> {
  return database.source.query(
    `SELECT to_jsonb(e) - 'direct_free_origin_key' AS enrollment
     FROM ${database.schema}.learning_enrollments e WHERE learner_id = $1 ORDER BY enrollment_id`,
    [learnerId],
  );
}

interface StoredRequest {
  readonly enrollment_id: string | null;
  readonly idempotency_key: string | null;
  readonly outcome: string | null;
  readonly created_enrollment_id: string | null;
  readonly created_origin_key: string | null;
}

function storedRequest(row: RequestRecord): StoredRequest {
  return {
    enrollment_id: row.enrollmentId,
    idempotency_key: row.key,
    outcome: row.outcome,
    created_enrollment_id: row.outcome === 'CREATED' ? row.enrollmentId : null,
    created_origin_key: row.outcome === 'CREATED' ? row.key : null,
  };
}

async function requests(
  manager: EntityManager,
  schema: string,
  learnerId: string,
): Promise<readonly StoredRequest[]> {
  return manager.query(
    `SELECT enrollment_id, idempotency_key, outcome, created_enrollment_id, created_origin_key
     FROM ${schema}.${DIRECT_FREE_REQUEST_TABLE} WHERE learner_id = $1 ORDER BY idempotency_key`,
    [learnerId],
  );
}

async function freshRequests(
  database: LearningDatabase,
  writer: EntityManager,
  learnerId: string,
): Promise<readonly StoredRequest[]> {
  const reader = database.source.createQueryRunner();
  try {
    await reader.connect();
    await expectSeparateBackends(writer, reader.manager);
    return await requests(reader.manager, database.schema, learnerId);
  } finally {
    await reader.release();
  }
}

interface BackendPid {
  readonly pid: number;
}

async function expectSeparateBackends(writer: EntityManager, reader: EntityManager): Promise<void> {
  const writerRows: readonly BackendPid[] = await writer.query('SELECT pg_backend_pid() AS pid');
  const readerRows: readonly BackendPid[] = await reader.query('SELECT pg_backend_pid() AS pid');
  expect(writerRows).toEqual([{ pid: expect.any(Number) }]);
  expect(readerRows).toEqual([{ pid: expect.any(Number) }]);
  expect(readerRows).not.toEqual(writerRows);
}
