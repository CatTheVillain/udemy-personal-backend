import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import request, { type Response } from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../src/app.module';
import { configureApplication } from '../../src/main';
import {
  REVOKE_ACQUISITION_ACCESS_PORT,
  type RevokeAcquisitionAccessPort,
} from '../../src/modules/learning/application/contracts/revoke-acquisition.contracts';
import { LearningCapturedAcquisitionScopeFactory } from '../../src/modules/learning/infrastructure/persistence/learning-captured-acquisition-scope.factory';
import { TypeOrmLessonProgressRepository } from '../../src/modules/learning/infrastructure/persistence/repositories/typeorm-lesson-progress.repository';
import { backendPid, startWriterTransaction } from '../fixtures/catalog-publication-lock.fixture';
import {
  afterRunnerQuery,
  authenticateLearningActor,
  awaitTestLatch,
  beforeRunnerQuery,
  captureFor,
  expectDatabaseBlock,
  type FixtureCapture,
  insertIdentity,
  type LearningDatabase,
  progressPath,
  publishInitialFixture,
  restrictLearningCourse,
  startLearningApplication,
  startLearningDatabase,
  testLatch,
  withIdentity,
} from './learning.fixture';

describe('Learning PostgreSQL linearization', () => {
  let app: INestApplication;
  let db: LearningDatabase;

  beforeAll(async () => {
    db = await startLearningDatabase();
    app = await startLearningApplication(db.source, AppModule, configureApplication);
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      jest.restoreAllMocks();
      await db?.close();
    }
  });

  it('LAP-AC-05: serializes simultaneous legitimate grants of the same acquisition', async () => {
    const learner = await authenticateLearningActor(app, db.source);
    const course = await publishInitialFixture(db.source, []);
    const input = captureFor(learner.id, course);
    const gate = testLatch();
    const winner = await startWriterTransaction(db.source, async (manager) => {
      const result = await LearningCapturedAcquisitionScopeFactory.withManager({
        manager,
      }).scope.grantCapturedAcquisition.grantCapturedAcquisition(input);
      await gate.pause();
      return result;
    });
    void winner.promise.catch(() => undefined);
    let retry: Promise<unknown> | undefined;
    try {
      await awaitTestLatch(gate, winner.promise);
      const duplicate = await startWriterTransaction(db.source, async (manager) =>
        LearningCapturedAcquisitionScopeFactory.withManager({
          manager,
        }).scope.grantCapturedAcquisition.grantCapturedAcquisition(input),
      );
      retry = duplicate.promise;
      void retry.catch(() => undefined);
      await expectDatabaseBlock(
        db.source,
        duplicate.pid,
        winner.pid,
        /catalog_courses[\s\S]*for update/u,
      );
      await expect(acquisitionRows(input)).resolves.toEqual([]);
      gate.release();
      const first = await winner.promise;
      const replay = await duplicate.promise;
      expect(first).toEqual({ enrollmentId: replay.enrollmentId, outcome: 'CREATED' });
      expect(replay.outcome).toBe('IDEMPOTENT_REPLAY');
      await expect(acquisitionRows(input)).resolves.toEqual([
        { enrollment_id: first.enrollmentId },
      ]);
    } finally {
      gate.release();
      await Promise.allSettled([winner.promise, retry]);
    }
  });

  it('LAP-AC-05: concurrent first completion and undo across targets share one durable progress key', async () => {
    const actor = await authenticateLearningActor(app, db.source);
    const lessonId = randomUUID();
    const course = await publishInitialFixture(db.source, [
      { id: lessonId, title: 'Same key', order: 0 },
    ]);
    const firstTarget = await enroll(captureFor(actor.id, course));
    const secondTarget = await enroll(captureFor(actor.id, course));
    const client = request(app.getHttpServer());
    const gate = testLatch();
    const source = app.get(DataSource);
    const original = source.createQueryRunner.bind(source);
    let completionPid: number | undefined;
    const spy = jest.spyOn(source, 'createQueryRunner').mockImplementation((mode) => {
      const runner = original(mode);
      afterRunnerQuery(runner, async (sql) => {
        if (
          completionPid === undefined &&
          /^insert into [\s\S]*learning_lesson_progress/u.test(sql)
        ) {
          completionPid = await backendPid(runner);
          await gate.pause();
        }
      });
      return runner;
    });
    const complete = requestResult(
      withIdentity(client.put(progressPath(firstTarget, lessonId)), actor).send({
        completed: true,
      }),
    );
    void complete.catch(() => undefined);
    let undo: Promise<Response> | undefined;
    try {
      await awaitTestLatch(gate, complete);
      if (completionPid === undefined)
        throw new Error('No PID for the transaction holding the first Progress write.');
      undo = requestResult(
        withIdentity(client.put(progressPath(secondTarget, lessonId)), actor).send({
          completed: false,
        }),
      );
      void undo.catch(() => undefined);
      await expectDatabaseBlock(
        db.source,
        null,
        completionPid,
        /learning_lesson_progress|catalog_courses[\s\S]*for update/u,
      );
      await expect(progressRows(course.revisionId)).resolves.toEqual([]);
      gate.release();
      const [first, second] = await Promise.all([complete, undo]);
      expect(first.status).toBe(200);
      expect(first.body).toEqual({
        data: {
          enrollmentTarget: firstTarget,
          stableLessonId: lessonId,
          completedAt: expect.any(String),
        },
      });
      expect(second.status).toBe(200);
      expect(second.body).toEqual({
        data: {
          enrollmentTarget: secondTarget,
          stableLessonId: lessonId,
          completedAt: null,
        },
      });
      await expect(progressRows(course.revisionId)).resolves.toEqual([
        { learner_id: actor.id, stable_lesson_id: lessonId, completed_at: null },
      ]);
      await expect(
        db.source.query(
          `INSERT INTO ${db.schema}.learning_lesson_progress
          (learner_id, acquired_course_revision_id, stable_lesson_id, completed_at)
         VALUES ($1, $2, $3, clock_timestamp())`,
          [actor.id, course.revisionId, lessonId],
        ),
      ).rejects.toMatchObject({ driverError: { code: '23505' } });
    } finally {
      gate.release();
      await Promise.allSettled([complete, undo]);
      spy.mockRestore();
    }
  });

  it('PR33 R1: PostgreSQL Progress collision rereads the winner without aborting the second transaction', async () => {
    const learnerId = await insertIdentity(db.source.manager, db.schema);
    const stableLessonId = randomUUID();
    const course = await publishInitialFixture(db.source, [
      { id: stableLessonId, title: 'Same key', order: 0 },
    ]);
    const key = { learnerId, acquiredCourseRevisionId: course.revisionId, stableLessonId };
    // HTTP contenders lock the same Course first. At this repository boundary we can
    // let both production key lookups return absent before either real INSERT starts.
    const firstRead = testLatch();
    const secondRead = testLatch();
    const winnerReady = testLatch();
    const progressLock = /^select\b[\s\S]*learning_lesson_progress[\s\S]*for update/u;
    const insertProgress = /^insert\b[\s\S]*learning_lesson_progress/u;
    const contenderStatements: string[] = [];
    const first = await startWriterTransaction(db.source, async (manager) => {
      if (manager.queryRunner === undefined) throw new Error('Expected a Progress writer runner.');
      afterRunnerQuery(manager.queryRunner, async (sql) => {
        if (progressLock.test(sql)) await firstRead.pause();
      });
      const result = await new TypeOrmLessonProgressRepository(manager).setCompletion({
        ...key,
        completed: true,
      });
      await winnerReady.pause();
      return result;
    });
    void first.promise.catch(() => undefined);
    let secondOperation: Promise<unknown> | undefined;
    try {
      await awaitTestLatch(firstRead, first.promise);
      const second = await startWriterTransaction(db.source, async (manager) => {
        if (manager.queryRunner === undefined)
          throw new Error('Expected a competing Progress runner.');
        let locks = 0;
        afterRunnerQuery(manager.queryRunner, async (sql) => {
          contenderStatements.push(sql);
          if (progressLock.test(sql)) {
            locks += 1;
            if (locks === 1) await secondRead.pause();
          }
        });
        const result = await new TypeOrmLessonProgressRepository(manager).setCompletion({
          ...key,
          completed: false,
        });
        await expect(manager.query('SELECT 1 AS usable')).resolves.toEqual([{ usable: 1 }]);
        return result;
      });
      secondOperation = second.promise;
      void secondOperation.catch(() => undefined);
      await awaitTestLatch(secondRead, second.promise);
      expect(first.pid).not.toBe(second.pid);
      await expect(progressRows(course.revisionId)).resolves.toEqual([]);
      firstRead.release();
      await awaitTestLatch(winnerReady, first.promise);
      secondRead.release();
      await expectDatabaseBlock(db.source, second.pid, first.pid, insertProgress);
      winnerReady.release();
      const [created, undone] = await Promise.all([first.promise, second.promise]);
      expect(created).toEqual({ ...key, completedAt: expect.any(String) });
      expect(undone).toEqual({ ...key, completedAt: null });
      expect(contenderStatements.filter((sql) => insertProgress.test(sql))).toEqual([
        expect.stringMatching(/on conflict[\s\S]*do nothing/u),
      ]);
      expect(contenderStatements.filter((sql) => progressLock.test(sql))).toHaveLength(2);
      await expect(progressRows(course.revisionId)).resolves.toEqual([
        { learner_id: learnerId, stable_lesson_id: stableLessonId, completed_at: null },
      ]);
    } finally {
      firstRead.release();
      secondRead.release();
      winnerReady.release();
      await Promise.allSettled([first.promise, secondOperation]);
    }
  });

  it('LAP-AC-05: a revoke wins against stale owned hint and prevents the pending progress write', async () => {
    const actor = await authenticateLearningActor(app, db.source);
    const lessonId = randomUUID();
    const course = await publishInitialFixture(db.source, [
      { id: lessonId, title: 'Revoke race', order: 0 },
    ]);
    const input = captureFor(actor.id, course);
    const target = await enroll(input);
    const gate = testLatch();
    const source = app.get(DataSource);
    const original = source.createQueryRunner.bind(source);
    let revokedPid: number | undefined;
    let waiterPid: number | undefined;
    const waiter = testLatch();
    const spy = jest.spyOn(source, 'createQueryRunner').mockImplementation((mode) => {
      const runner = original(mode);
      if (revokedPid !== undefined) {
        beforeRunnerQuery(runner, async (sql, args) => {
          if (/learning_enrollments[\s\S]*for update/u.test(sql) && args.includes(target)) {
            expect(args).toContain(actor.id);
            waiterPid = await backendPid(runner);
            await waiter.pause();
          }
        });
        return runner;
      }
      afterRunnerQuery(runner, async (sql) => {
        if (revokedPid === undefined && /^update [\s\S]*learning_enrollments/u.test(sql)) {
          revokedPid = await backendPid(runner);
          await gate.pause();
        }
      });
      return runner;
    });
    const revoke = app.get<RevokeAcquisitionAccessPort>(REVOKE_ACQUISITION_ACCESS_PORT);
    const revocation = revoke.revokeAcquisitionAccess({
      acquisitionId: input.acquisitionId,
      revokedAt: '2026-12-12T00:01:00.456Z',
      sourceOrderId: input.capturedOrderId,
      sourceEventId: randomUUID(),
    });
    void revocation.catch(() => undefined);
    let attempt: Promise<Response> | undefined;
    try {
      await awaitTestLatch(gate, revocation);
      if (revokedPid === undefined)
        throw new Error('No PID for the transaction holding the revoke.');
      attempt = requestResult(
        withIdentity(request(app.getHttpServer()).put(progressPath(target, lessonId)), actor).send({
          completed: true,
        }),
      );
      void attempt.catch(() => undefined);
      const premature = attempt.then((response) => {
        throw new Error(
          `Progress returned ${response.status} before its owned Enrollment lock reached the database.`,
        );
      });
      void premature.catch(() => undefined);
      await Promise.race([awaitTestLatch(waiter, attempt), premature]);
      if (waiterPid === undefined)
        throw new Error('No waiter PID for the verified enrollment lock query.');
      waiter.release();
      // The full Enrollment projection can exceed pg_stat_activity's query length.
      await expectDatabaseBlock(db.source, waiterPid, revokedPid, /^select/u);
      gate.release();
      await expect(revocation).resolves.toEqual({ enrollmentId: target, outcome: 'REVOKED' });
      const denied = await attempt;
      expect(denied.status).toBe(404);
      expect(denied.body.code).toBe('LEARNING_TARGET_NOT_FOUND');
      await expect(progressRows(course.revisionId)).resolves.toEqual([]);
    } finally {
      gate.release();
      waiter.release();
      await Promise.allSettled([revocation, attempt]);
      spy.mockRestore();
    }
  });

  it('LAP-AC-05: a Catalog restriction wins and the waiting request makes no durable write', async () => {
    const actor = await authenticateLearningActor(app, db.source);
    const lessonId = randomUUID();
    const course = await publishInitialFixture(db.source, [
      { id: lessonId, title: 'Restriction race', order: 0 },
    ]);
    const target = await enroll(captureFor(actor.id, course));
    const gate = testLatch();
    const writer = await startWriterTransaction(db.source, async (manager) => {
      await restrictLearningCourse(manager, course);
      await gate.pause();
    });
    void writer.promise.catch(() => undefined);
    let attempt: Promise<Response> | undefined;
    try {
      await awaitTestLatch(gate, writer.promise);
      attempt = requestResult(
        withIdentity(request(app.getHttpServer()).put(progressPath(target, lessonId)), actor).send({
          completed: true,
        }),
      );
      void attempt.catch(() => undefined);
      await expectDatabaseBlock(
        db.source,
        null,
        writer.pid,
        /catalog_courses[\s\S]*for (update|share)/u,
      );
      gate.release();
      await writer.promise;
      const denied = await attempt;
      expect(denied.status).toBe(403);
      expect(denied.body.code).toBe('LEARNING_ACCESS_DENIED');
      await expect(progressRows(course.revisionId)).resolves.toEqual([]);
    } finally {
      gate.release();
      await Promise.allSettled([writer.promise, attempt]);
    }
  });

  async function acquisitionRows(input: FixtureCapture): Promise<readonly unknown[]> {
    return db.source.query(
      `SELECT enrollment_id FROM ${db.schema}.learning_enrollments WHERE acquisition_id = $1`,
      [input.acquisitionId],
    );
  }

  async function progressRows(revisionId: string): Promise<readonly unknown[]> {
    return db.source.query(
      `SELECT learner_id, stable_lesson_id, completed_at
      FROM ${db.schema}.learning_lesson_progress WHERE acquired_course_revision_id = $1`,
      [revisionId],
    );
  }

  async function enroll(input: FixtureCapture): Promise<string> {
    const grant = await db.source.transaction((manager) =>
      LearningCapturedAcquisitionScopeFactory.withManager({
        manager,
      }).scope.grantCapturedAcquisition.grantCapturedAcquisition(input),
    );
    expect(grant.outcome).toBe('CREATED');
    return grant.enrollmentId;
  }
});

function requestResult(attempt: PromiseLike<Response>): Promise<Response> {
  return Promise.resolve(attempt);
}
