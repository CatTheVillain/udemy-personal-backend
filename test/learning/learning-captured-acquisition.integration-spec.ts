import { randomUUID } from 'node:crypto';

import type { EntityManager } from 'typeorm';

import { AddLearningEnrollmentAndProgress1762041600000 } from '../../src/migrations/1762041600000-add-learning-enrollment-and-progress';
import { AddLearningDirectFreeAcquisitions1762214400000 } from '../../src/migrations/1762214400000-add-learning-direct-free-acquisitions';
import { TypeOrmCatalogLearningSnapshotFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-learning-snapshot.factory';
import type { GrantCapturedAcquisitionResult } from '../../src/modules/learning/application/contracts/captured-acquisition.contracts';
import { LearningCapturedAcquisitionScopeFactory } from '../../src/modules/learning/infrastructure/persistence/learning-captured-acquisition-scope.factory';
import { backendPid, startWriterTransaction } from '../fixtures/catalog-publication-lock.fixture';
import {
  afterRunnerQuery,
  awaitTestLatch,
  captureFor,
  expectDatabaseBlock,
  type FixtureCapture,
  insertIdentity,
  type LearningDatabase,
  publishInitialFixture,
  releaseLearningRunner,
  restrictLearningCourse,
  startLearningDatabase,
  testLatch,
} from './learning.fixture';

const COURSE_LOCK = /catalog_courses[\s\S]*for update/u;
const ENROLLMENT_LOCK = /learning_enrollments[\s\S]*for update/u;
const NOT_LOCKED_ACQUISITION_READ = /^select [\s\S]*learning_enrollments[\s\S]*acquisition_id/u;

describe('Learning captured-acquisition caller scope (PostgreSQL)', () => {
  let db: LearningDatabase;

  beforeAll(async () => {
    db = await startLearningDatabase();
    await db.source.query(
      `CREATE TABLE ${db.schema}.learning_test_caller_effects (id uuid PRIMARY KEY)`,
    );
  });

  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => db?.close());

  it('migration down drops the empty Learning shape and refuses to erase populated history', async () => {
    const migration = new AddLearningEnrollmentAndProgress1762041600000();
    const successor = new AddLearningDirectFreeAcquisitions1762214400000();
    const downToPreLearning = async (manager: EntityManager): Promise<void> => {
      if (manager.queryRunner === undefined)
        throw new Error('Expected migration caller transaction.');
      // Recreate the original migration boundary inside the same rollback-scoped transaction.
      await successor.down(manager.queryRunner);
      await migration.down(manager.queryRunner);
    };
    const restoreEmpty = new Error('Restore schema after observing empty-test DDL.');
    const learningTables = `SELECT to_regclass($1) AS enrollment, to_regclass($2) AS progress`;
    const tableNames = [
      `${db.schema}.learning_enrollments`,
      `${db.schema}.learning_lesson_progress`,
    ];
    await expect(
      db.source.transaction(async (manager) => {
        await downToPreLearning(manager);
        await expect(manager.query(learningTables, tableNames)).resolves.toEqual([
          { enrollment: null, progress: null },
        ]);
        throw restoreEmpty;
      }),
    ).rejects.toBe(restoreEmpty);
    await expect(db.source.query(learningTables, tableNames)).resolves.toEqual([
      { enrollment: expect.any(String), progress: expect.any(String) },
    ]);

    const course = await publishInitialFixture(db.source, [
      { id: randomUUID(), title: 'Preserve history', order: 0 },
    ]);
    const lesson = course.lessons[0];
    if (lesson === undefined) throw new Error('Expected the preserved progress lesson.');
    const capture = captureFor(await insertIdentity(db.source.manager, db.schema), course);
    const enrollment = await db.source.transaction((manager) => grant(manager, capture));
    const rejectDowngrade = async (): Promise<void> => {
      await expect(db.source.transaction(downToPreLearning)).rejects.toMatchObject({
        driverError: { code: 'P0001', message: 'Learning history requires a forward migration' },
      });
    };
    await expect(
      db.source.query(`SELECT * FROM ${db.schema}.learning_lesson_progress`),
    ).resolves.toEqual([]);
    await rejectDowngrade();
    await expect(persisted(capture.acquisitionId)).resolves.toEqual([
      expect.objectContaining({ enrollment_id: enrollment.enrollmentId }),
    ]);

    await db.source.query(
      `INSERT INTO ${db.schema}.learning_lesson_progress
      (learner_id, acquired_course_revision_id, stable_lesson_id, completed_at)
      VALUES ($1, $2, $3, $4)`,
      [capture.learnerId, capture.acquiredCourseRevisionId, lesson.id, capture.capturedAt],
    );
    await rejectDowngrade();
    await expect(persisted(capture.acquisitionId)).resolves.toEqual([
      expect.objectContaining({ enrollment_id: enrollment.enrollmentId }),
    ]);
    await expect(
      db.source.query(
        `SELECT stable_lesson_id, completed_at FROM ${db.schema}.learning_lesson_progress
       WHERE learner_id = $1 AND acquired_course_revision_id = $2`,
        [capture.learnerId, capture.acquiredCourseRevisionId],
      ),
    ).resolves.toEqual([
      { stable_lesson_id: lesson.id, completed_at: new Date(capture.capturedAt) },
    ]);

    await db.source.query(
      `DELETE FROM ${db.schema}.learning_enrollments WHERE enrollment_id = $1`,
      [enrollment.enrollmentId],
    );
    await expect(
      db.source.query(`SELECT * FROM ${db.schema}.learning_enrollments`),
    ).resolves.toEqual([]);
    await rejectDowngrade();
    await expect(
      db.source.query(
        `SELECT stable_lesson_id, completed_at FROM ${db.schema}.learning_lesson_progress
         WHERE learner_id = $1 AND acquired_course_revision_id = $2`,
        [capture.learnerId, capture.acquiredCourseRevisionId],
      ),
    ).resolves.toEqual([
      { stable_lesson_id: lesson.id, completed_at: new Date(capture.capturedAt) },
    ]);
  });

  it('LAP-AC-07: commits seven immutable facts with the caller and rolls back a post-grant failure', async () => {
    const capture = await newCapture();
    const enrollmentId = await db.source.transaction(async (manager) => {
      const runner = manager.queryRunner;
      if (runner === undefined) throw new Error('Expected the outer acquisition query runner.');
      const trace = jest.spyOn(runner, 'query');
      const bound = LearningCapturedAcquisitionScopeFactory.withManager({ manager });
      expect(Object.keys(bound)).toEqual(['scope']);
      expect(Object.keys(bound.scope)).toEqual(['grantCapturedAcquisition']);
      const port = bound.scope.grantCapturedAcquisition;
      expect(Object.keys(port)).toEqual(['grantCapturedAcquisition']);
      await mark(manager, capture.acquisitionId);
      const result = await port.grantCapturedAcquisition(capture);
      expect(result).toEqual({ enrollmentId: expect.any(String), outcome: 'CREATED' });
      expect(
        trace.mock.calls.some(([sql]) =>
          /start transaction|savepoint|commit/u.test(sql.toLowerCase()),
        ),
      ).toBe(false);
      await expect(persisted(capture.acquisitionId)).resolves.toEqual([]);
      await expect(marker(capture.acquisitionId)).resolves.toEqual([]);
      return result.enrollmentId;
    });
    await expect(persisted(capture.acquisitionId)).resolves.toEqual([
      {
        enrollment_id: enrollmentId,
        acquisition_id: capture.acquisitionId,
        learner_id: capture.learnerId,
        course_id: capture.courseId,
        acquired_course_revision_id: capture.acquiredCourseRevisionId,
        captured_order_id: capture.capturedOrderId,
        captured_attempt_reservation_id: capture.capturedAttemptReservationId,
        captured_at: new Date(capture.capturedAt),
        status: 'ACTIVE',
      },
    ]);
    await expect(marker(capture.acquisitionId)).resolves.toEqual([{ id: capture.acquisitionId }]);
    await expect(db.source.transaction((manager) => grant(manager, capture))).resolves.toEqual({
      enrollmentId,
      outcome: 'IDEMPOTENT_REPLAY',
    });
    const revocationEvent = randomUUID();
    await db.source.query(
      `UPDATE ${db.schema}.learning_enrollments SET status = 'REVOKED', revoked_at = $2,
         revocation_source_order_id = $3, revocation_source_event_id = $4 WHERE enrollment_id = $1`,
      [enrollmentId, capture.capturedAt, capture.capturedOrderId, revocationEvent],
    );
    const readRevocation = async (): Promise<readonly unknown[]> =>
      db.source.query(
        `SELECT status, revoked_at, revocation_source_order_id, revocation_source_event_id
         FROM ${db.schema}.learning_enrollments WHERE enrollment_id = $1`,
        [enrollmentId],
      );
    const revokedBeforeReplay = await readRevocation();
    expect(revokedBeforeReplay).toEqual([
      {
        status: 'REVOKED',
        revoked_at: new Date(capture.capturedAt),
        revocation_source_order_id: capture.capturedOrderId,
        revocation_source_event_id: revocationEvent,
      },
    ]);
    await expect(db.source.transaction((manager) => grant(manager, capture))).resolves.toEqual({
      enrollmentId,
      outcome: 'ALREADY_REVOKED',
    });
    await expect(readRevocation()).resolves.toEqual(revokedBeforeReplay);

    const rollback = {
      ...capture,
      acquisitionId: randomUUID(),
      capturedOrderId: randomUUID(),
      capturedAttemptReservationId: randomUUID(),
    };
    const deliberate = new Error('Caller operation failed after verified grant.');
    let reachedGrant = false;
    await expect(
      db.source.transaction(async (manager) => {
        await mark(manager, rollback.acquisitionId);
        expect(await grant(manager, rollback)).toMatchObject({ outcome: 'CREATED' });
        expect(
          await manager.query(
            `SELECT enrollment_id FROM ${db.schema}.learning_enrollments WHERE acquisition_id = $1`,
            [rollback.acquisitionId],
          ),
        ).toHaveLength(1);
        reachedGrant = true;
        throw deliberate;
      }),
    ).rejects.toBe(deliberate);
    expect(reachedGrant).toBe(true);
    await expect(persisted(rollback.acquisitionId)).resolves.toEqual([]);
    await expect(marker(rollback.acquisitionId)).resolves.toEqual([]);

    const missing = { ...rollback, courseId: randomUUID() };
    await expect(
      db.source.transaction(async (manager) => {
        await mark(manager, missing.acquisitionId);
        await grant(manager, missing);
      }),
    ).rejects.toMatchObject({ code: 'catalog_learning_course_missing' });
    await expect(persisted(missing.acquisitionId)).resolves.toEqual([]);
    await expect(marker(missing.acquisitionId)).resolves.toEqual([]);
  });

  it('LAP-AC-08: compares all seven-field bindings before locking and gives existing binding priority over missing Course', async () => {
    const original = await newCapture();
    const existing = await db.source.transaction((manager) => grant(manager, original));
    const wrongLearner = await insertIdentity(db.source.manager, db.schema);
    const other = await publishInitialFixture(db.source, []);
    const changes = [
      { learnerId: wrongLearner },
      { courseId: other.id },
      { courseId: randomUUID() },
      { acquiredCourseRevisionId: other.revisionId },
      { capturedOrderId: randomUUID() },
      { capturedAttemptReservationId: randomUUID() },
      { capturedAt: '2026-12-12T00:00:00.124Z' },
    ];
    for (const change of changes) {
      const sentinel = randomUUID();
      const queries: string[] = [];
      await expect(
        db.source.transaction(async (manager) => {
          const runner = manager.queryRunner;
          if (runner === undefined) throw new Error('Expected the outer acquisition query runner.');
          afterRunnerQuery(runner, (sql) => {
            queries.push(sql);
          });
          await mark(manager, sentinel);
          await grant(manager, { ...original, ...change });
        }),
      ).rejects.toMatchObject({ name: 'AcquisitionBindingConflict' });
      expect(queries.some((sql) => COURSE_LOCK.test(sql) || ENROLLMENT_LOCK.test(sql))).toBe(false);
      await expect(marker(sentinel)).resolves.toEqual([]);
    }
    const replayQueries: string[] = [];
    await expect(
      db.source.transaction((manager) => {
        if (manager.queryRunner === undefined) throw new Error('Expected replay manager.');
        afterRunnerQuery(manager.queryRunner, (sql) => {
          replayQueries.push(sql);
        });
        return grant(manager, original);
      }),
    ).resolves.toEqual({
      enrollmentId: existing.enrollmentId,
      outcome: 'IDEMPOTENT_REPLAY',
    });
    const courseLock = replayQueries.findIndex((sql) => COURSE_LOCK.test(sql));
    expect(courseLock).toBeGreaterThanOrEqual(0);
    expect(replayQueries.findIndex((sql) => ENROLLMENT_LOCK.test(sql))).toBeGreaterThan(courseLock);
  });

  it('LAP-AC-07/08: rejects a default manager and rolls back an inconsistent Catalog lock result', async () => {
    expect(() =>
      LearningCapturedAcquisitionScopeFactory.withManager({ manager: db.source.manager }),
    ).toThrow(expect.objectContaining({ code: 'captured_acquisition_persistence_unavailable' }));
    const input = await newCapture();
    const real = TypeOrmCatalogLearningSnapshotFactory.withManager.bind(
      TypeOrmCatalogLearningSnapshotFactory,
    );
    const observed: string[] = [];
    const spy = jest
      .spyOn(TypeOrmCatalogLearningSnapshotFactory, 'withManager')
      .mockImplementation((manager) => {
        const ports = real(manager);
        return {
          ...ports,
          courseLock: {
            lock: async (key) => ({
              ...(await ports.courseLock.lock(key)),
              courseId: randomUUID(),
            }),
          },
        };
      });
    try {
      await expect(
        db.source.transaction(async (manager) => {
          if (manager.queryRunner === undefined) throw new Error('Expected caller transaction.');
          afterRunnerQuery(manager.queryRunner, (sql) => {
            observed.push(sql);
          });
          await mark(manager, input.acquisitionId);
          return grant(manager, input);
        }),
      ).rejects.toMatchObject({ code: 'captured_acquisition_persistence_unavailable' });
      expect(observed.some((sql) => COURSE_LOCK.test(sql))).toBe(true);
      expect(
        observed.some(
          (sql) => ENROLLMENT_LOCK.test(sql) || /^insert[\s\S]*learning_enrollments/u.test(sql),
        ),
      ).toBe(false);
      await expect(persisted(input.acquisitionId)).resolves.toEqual([]);
      await expect(marker(input.acquisitionId)).resolves.toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('LAP-AC-08: a missing input Course stays missing when a different Course binds during that lock attempt', async () => {
    const competing = await newCapture();
    const missing = { ...competing, courseId: randomUUID() };
    const gate = testLatch();
    const queries: string[] = [];
    const attempt = db.source.transaction(async (manager) => {
      if (manager.queryRunner === undefined) throw new Error('Expected caller transaction.');
      afterRunnerQuery(manager.queryRunner, async (sql) => {
        queries.push(sql);
        if (COURSE_LOCK.test(sql)) await gate.pause();
      });
      await mark(manager, missing.acquisitionId);
      return grant(manager, missing);
    });
    void attempt.catch(() => undefined);
    try {
      await awaitTestLatch(gate, attempt);
      const winner = await db.source.transaction((manager) => grant(manager, competing));
      gate.release();
      await expect(attempt).rejects.toMatchObject({ code: 'catalog_learning_course_missing' });
      expect(
        queries.some(
          (sql) => ENROLLMENT_LOCK.test(sql) || /^insert[\s\S]*learning_enrollments/u.test(sql),
        ),
      ).toBe(false);
      await expect(marker(missing.acquisitionId)).resolves.toEqual([]);
      await expect(persisted(missing.acquisitionId)).resolves.toEqual([
        expect.objectContaining({
          enrollment_id: winner.enrollmentId,
          course_id: competing.courseId,
        }),
      ]);
    } finally {
      gate.release();
      await attempt.catch(() => undefined);
    }
  });

  it.each([1, 2])(
    'LAP-AC-08: rechecks a cross-Course winner committed after absent read %d without aborting or locking it',
    async (readNumber) => {
      const first = await newCapture();
      const other = await publishInitialFixture(db.source, []);
      const second = { ...first, courseId: other.id, acquiredCourseRevisionId: other.revisionId };
      const a = db.source.createQueryRunner();
      const b = db.source.createQueryRunner();
      const latch = testLatch();
      const observed: string[] = [];
      let reads = 0;
      await a.connect();
      await b.connect();
      let attempt: Promise<unknown> | undefined;
      try {
        expect(await backendPid(a)).not.toBe(await backendPid(b));
        await a.startTransaction();
        await a.query("SET LOCAL lock_timeout = '1200ms'");
        await mark(a.manager, first.acquisitionId);
        afterRunnerQuery(a, async (sql) => {
          observed.push(sql);
          if (NOT_LOCKED_ACQUISITION_READ.test(sql) && !ENROLLMENT_LOCK.test(sql)) {
            reads += 1;
            if (reads === readNumber) await latch.pause();
          }
        });
        attempt = grant(a.manager, first);
        void attempt.catch(() => undefined);
        await awaitTestLatch(latch, attempt);
        await b.startTransaction();
        const winner = await grant(b.manager, second);
        await b.commitTransaction();
        expect(winner.outcome).toBe('CREATED');
        await b.startTransaction();
        await b.query(
          `SELECT enrollment_id FROM ${db.schema}.learning_enrollments WHERE enrollment_id = $1 FOR UPDATE`,
          [winner.enrollmentId],
        );
        latch.release();
        await expect(attempt).rejects.toMatchObject({ name: 'AcquisitionBindingConflict' });
        await expect(a.query('SELECT 1 AS usable')).resolves.toEqual([{ usable: 1 }]);
        expect(observed.some((sql) => ENROLLMENT_LOCK.test(sql))).toBe(false);
        const collision = observed.filter((sql) =>
          /^insert into [\s\S]*learning_enrollments/u.test(sql),
        );
        if (readNumber === 2) {
          expect(collision).toHaveLength(1);
          expect(collision[0]).toMatch(/on conflict[\s\S]*do nothing/u);
        } else {
          expect(collision).toEqual([]);
        }
        await a.rollbackTransaction();
        await b.commitTransaction();
        await expect(marker(first.acquisitionId)).resolves.toEqual([]);
        const rows = await persisted(first.acquisitionId);
        expect(rows).toEqual([
          expect.objectContaining({
            enrollment_id: winner.enrollmentId,
            course_id: other.id,
          }),
        ]);
      } finally {
        latch.release();
        await releaseLearningRunner(b);
        await attempt?.catch(() => undefined);
        await releaseLearningRunner(a);
      }
    },
  );

  it('LAP-AC-05/08: holds the real Course writer and duplicate grant outside the Course-lock window', async () => {
    const course = await publishInitialFixture(db.source, []);
    const learner = await insertIdentity(db.source.manager, db.schema);
    const input = captureFor(learner, course);
    const first = db.source.createQueryRunner();
    const latch = testLatch();
    const sqlTrace: string[] = [];
    let initial: Promise<GrantCapturedAcquisitionResult> | undefined;
    let contender: Promise<unknown> | undefined;
    await first.connect();
    await first.startTransaction();
    try {
      afterRunnerQuery(first, async (sql) => {
        sqlTrace.push(sql);
        if (COURSE_LOCK.test(sql)) await latch.pause();
      });
      initial = grant(first.manager, input);
      void initial.catch(() => undefined);
      await awaitTestLatch(latch, initial);
      const writer = await startWriterTransaction(db.source, (manager) =>
        restrictLearningCourse(manager, course),
      );
      contender = writer.promise;
      void contender.catch(() => undefined);
      await expectDatabaseBlock(db.source, writer.pid, await backendPid(first), COURSE_LOCK);
      expect(sqlTrace.some((sql) => ENROLLMENT_LOCK.test(sql))).toBe(false);
      latch.release();
      const created = await initial;
      await first.commitTransaction();
      await writer.promise;
      const duplicate = await db.source.transaction((manager) => grant(manager, input));
      expect(created).toEqual({ enrollmentId: duplicate.enrollmentId, outcome: 'CREATED' });
      expect(duplicate.outcome).toBe('IDEMPOTENT_REPLAY');
      expect(await persisted(input.acquisitionId)).toHaveLength(1);
      expect(
        await db.source.query(
          `SELECT restriction_scope AS scope
        FROM ${db.schema}.catalog_course_public_visibility_states WHERE course_id = $1`,
          [course.id],
        ),
      ).toEqual([{ scope: 'WHOLE_COURSE' }]);
    } finally {
      latch.release();
      await initial?.catch(() => undefined);
      await releaseLearningRunner(first);
      await contender?.catch(() => undefined);
    }
  });

  it('LAP-AC-08 control: a writer commits while a test-only grant traverses the same window without the Course lock', async () => {
    const course = await publishInitialFixture(db.source, []);
    const learner = await insertIdentity(db.source.manager, db.schema);
    const input = captureFor(learner, course);
    const latch = testLatch();
    const real = TypeOrmCatalogLearningSnapshotFactory.withManager.bind(
      TypeOrmCatalogLearningSnapshotFactory,
    );
    const spy = jest
      .spyOn(TypeOrmCatalogLearningSnapshotFactory, 'withManager')
      .mockImplementation((manager) => ({
        ...real(manager),
        courseLock: {
          lock: async () => {
            await latch.pause();
            return { courseId: course.id, courseOwnerId: course.ownerId };
          },
        },
      }));
    const attempt = db.source.transaction((manager) => grant(manager, input));
    void attempt.catch(() => undefined);
    try {
      await awaitTestLatch(latch, attempt);
      await db.source.transaction(async (manager) => {
        await manager.query("SET LOCAL lock_timeout = '1200ms'");
        await restrictLearningCourse(manager, course);
      });
      await expect(persisted(input.acquisitionId)).resolves.toEqual([]);
      latch.release();
      await expect(attempt).resolves.toMatchObject({ outcome: 'CREATED' });
    } finally {
      latch.release();
      await attempt.catch(() => undefined);
      spy.mockRestore();
    }
  });

  async function newCapture(): Promise<FixtureCapture> {
    const course = await publishInitialFixture(db.source, []);
    const learner = await insertIdentity(db.source.manager, db.schema);
    return captureFor(learner, course);
  }

  async function mark(manager: EntityManager, id: string): Promise<void> {
    await manager.query(`INSERT INTO ${db.schema}.learning_test_caller_effects (id) VALUES ($1)`, [
      id,
    ]);
  }

  async function marker(id: string): Promise<unknown> {
    return db.source.query(
      `SELECT id FROM ${db.schema}.learning_test_caller_effects WHERE id = $1`,
      [id],
    );
  }

  async function persisted(acquisition: string): Promise<readonly unknown[]> {
    return db.source.query(
      `SELECT enrollment_id, acquisition_id, learner_id, course_id, acquired_course_revision_id,
         captured_order_id, captured_attempt_reservation_id, captured_at, status
       FROM ${db.schema}.learning_enrollments WHERE acquisition_id = $1`,
      [acquisition],
    );
  }
});

function grant(
  manager: EntityManager,
  input: FixtureCapture,
): Promise<GrantCapturedAcquisitionResult> {
  return LearningCapturedAcquisitionScopeFactory.withManager({
    manager,
  }).scope.grantCapturedAcquisition.grantCapturedAcquisition(input);
}
