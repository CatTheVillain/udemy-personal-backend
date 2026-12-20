import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import request, { type Agent, type Response, type Test } from 'supertest';
import { DataSource, type QueryRunner } from 'typeorm';

import { AppModule } from '../../src/app.module';
import { configureApplication } from '../../src/main';
import {
  REVOKE_ACQUISITION_ACCESS_PORT,
  type RevokeAcquisitionAccessPort,
} from '../../src/modules/learning/application/contracts/revoke-acquisition.contracts';
import { LearningCapturedAcquisitionScopeFactory } from '../../src/modules/learning/infrastructure/persistence/learning-captured-acquisition-scope.factory';
import {
  afterRunnerQuery,
  authenticateLearningActor,
  awaitTestLatch,
  beforeRunnerQuery,
  captureFor,
  databaseSchema,
  expectDatabaseBlock,
  type FixtureCapture,
  type LearningActor,
  type LearningDatabase,
  type TestLatch,
  publishInitialFixture,
  startLearningApplication,
  startLearningDatabase,
  testLatch,
  withIdentity,
} from './learning.fixture';

describe('Learning organization PostgreSQL linearization', () => {
  let app: INestApplication;
  let database: LearningDatabase;
  let filteredReadActor: LearningActor | undefined;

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

  it('serializes competing inverse states and leaves the stale request conflicted', async () => {
    const actor = await authenticateLearningActor(app, database.source);
    const course = await publishInitialFixture(database.source, []);
    const enrollmentTarget = await grant(database.source, captureFor(actor.id, course));
    const source = app.get(DataSource);
    const updateHeld = testLatch();
    const waitingLock = testLatch();
    const original = source.createQueryRunner.bind(source);
    let writerPid: number | undefined;
    let writerSeen = false;
    const spy = jest.spyOn(source, 'createQueryRunner').mockImplementation((mode) => {
      const runner = original(mode);
      if (writerSeen) {
        beforeRunnerQuery(runner, async (sql, parameters) => {
          if (
            /learning_enrollments[\s\S]*for update/u.test(sql) &&
            parameters.includes(enrollmentTarget)
          ) {
            await waitingLock.pause();
          }
        });
      } else {
        afterRunnerQuery(runner, async (sql) => {
          if (/^update [\s\S]*learning_enrollments/u.test(sql)) {
            writerSeen = true;
            writerPid = runnerBackendPid(runner);
            await updateHeld.pause();
          }
        });
      }
      return runner;
    });
    const client = request(app.getHttpServer());
    const archive = requestResult(
      organizationRequest(client, actor, enrollmentTarget, 'ARCHIVED', '0'),
    );
    void archive.catch(() => undefined);
    let restore: Promise<Response> | undefined;
    try {
      await awaitTestLatch(updateHeld, archive);
      if (writerPid === undefined) throw new Error('Expected archive writer PID.');
      restore = requestResult(organizationRequest(client, actor, enrollmentTarget, 'ACTIVE', '0'));
      void restore.catch(() => undefined);
      await awaitTestLatch(waitingLock, restore);
      waitingLock.release();
      await expectDatabaseBlock(database.source, null, writerPid, /^select/u);
      updateHeld.release();

      await expect(archive).resolves.toMatchObject({ status: 200 });
      const conflicted = await restore;
      expect(conflicted.status).toBe(409);
      expect(conflicted.body.code).toBe('LEARNING_ORGANIZATION_CONFLICT');
      await expect(organizationRow(enrollmentTarget)).resolves.toEqual([
        {
          archived_at: expect.any(Date),
          organization_version: '1',
          status: 'ACTIVE',
        },
      ]);
    } finally {
      updateHeld.release();
      waitingLock.release();
      await Promise.allSettled([archive, restore]);
      spy.mockRestore();
    }
  });

  it('preserves the original archive instant for an immediately preceding-version replay', async () => {
    const actor = await authenticateLearningActor(app, database.source);
    const course = await publishInitialFixture(database.source, []);
    const enrollmentTarget = await grant(database.source, captureFor(actor.id, course));
    const client = request(app.getHttpServer());

    const first = await organizationRequest(
      client,
      actor,
      enrollmentTarget,
      'ARCHIVED',
      '0',
    ).expect(200);
    const replay = await organizationRequest(
      client,
      actor,
      enrollmentTarget,
      'ARCHIVED',
      '0',
    ).expect(200);
    const restored = await organizationRequest(
      client,
      actor,
      enrollmentTarget,
      'ACTIVE',
      '1',
    ).expect(200);
    const staleReplay = await organizationRequest(
      client,
      actor,
      enrollmentTarget,
      'ARCHIVED',
      '0',
    ).expect(409);

    expect(replay.body.data).toEqual(first.body.data);
    expect(restored.body.data).toMatchObject({
      organizationState: 'ACTIVE',
      archivedAt: null,
      organizationVersion: '2',
    });
    expect(staleReplay.body).not.toHaveProperty('data');
    await expect(organizationRow(enrollmentTarget)).resolves.toEqual([
      { archived_at: null, organization_version: '2', status: 'ACTIVE' },
    ]);
  });

  it('serializes a revocation and organization without restoring entitlement', async () => {
    const actor = await authenticateLearningActor(app, database.source);
    const course = await publishInitialFixture(database.source, []);
    const capture = captureFor(actor.id, course);
    const enrollmentTarget = await grant(database.source, capture);
    const source = app.get(DataSource);
    const revokeHeld = testLatch();
    const organizationWaiting = testLatch();
    const original = source.createQueryRunner.bind(source);
    let revokePid: number | undefined;
    let revocationSeen = false;
    const spy = jest.spyOn(source, 'createQueryRunner').mockImplementation((mode) => {
      const runner = original(mode);
      if (revocationSeen) {
        beforeRunnerQuery(runner, async (sql, parameters) => {
          if (
            /learning_enrollments[\s\S]*for update/u.test(sql) &&
            parameters.includes(enrollmentTarget)
          ) {
            await organizationWaiting.pause();
          }
        });
      } else {
        afterRunnerQuery(runner, async (sql) => {
          if (/^update [\s\S]*learning_enrollments/u.test(sql)) {
            revocationSeen = true;
            revokePid = runnerBackendPid(runner);
            await revokeHeld.pause();
          }
        });
      }
      return runner;
    });
    const revoke = app.get<RevokeAcquisitionAccessPort>(REVOKE_ACQUISITION_ACCESS_PORT);
    const revocation = revoke.revokeAcquisitionAccess({
      acquisitionId: capture.acquisitionId,
      sourceOrderId: capture.capturedOrderId,
      sourceEventId: randomUUID(),
      revokedAt: '2026-12-16T00:00:00.000Z',
    });
    void revocation.catch(() => undefined);
    let archive: Promise<Response> | undefined;
    try {
      await awaitTestLatch(revokeHeld, revocation);
      if (revokePid === undefined) throw new Error('Expected revocation writer PID.');
      archive = requestResult(
        organizationRequest(request(app.getHttpServer()), actor, enrollmentTarget, 'ARCHIVED', '0'),
      );
      void archive.catch(() => undefined);
      await awaitTestLatch(organizationWaiting, archive);
      organizationWaiting.release();
      await expectDatabaseBlock(database.source, null, revokePid, /^select/u);
      revokeHeld.release();

      await expect(revocation).resolves.toEqual({
        enrollmentId: enrollmentTarget,
        outcome: 'REVOKED',
      });
      await expect(archive).resolves.toMatchObject({ status: 200 });
      await expect(organizationRow(enrollmentTarget)).resolves.toEqual([
        { archived_at: expect.any(Date), organization_version: '1', status: 'REVOKED' },
      ]);
    } finally {
      revokeHeld.release();
      organizationWaiting.release();
      await Promise.allSettled([revocation, archive]);
      spy.mockRestore();
    }
  });

  it('serializes duplicate intent and rejects a stale Undo after later organization changes', async () => {
    const actor = await authenticateLearningActor(app, database.source);
    const course = await publishInitialFixture(database.source, []);
    const enrollmentTarget = await grant(database.source, captureFor(actor.id, course));
    const client = request(app.getHttpServer());
    const source = app.get(DataSource);
    const updateHeld = testLatch();
    const replayWaiting = testLatch();
    const original = source.createQueryRunner.bind(source);
    let writerPid: number | undefined;
    let writerSeen = false;
    const spy = jest.spyOn(source, 'createQueryRunner').mockImplementation((mode) => {
      const runner = original(mode);
      if (writerSeen) {
        beforeRunnerQuery(runner, async (sql, parameters) => {
          if (
            /learning_enrollments[\s\S]*for update/u.test(sql) &&
            parameters.includes(enrollmentTarget)
          ) {
            await replayWaiting.pause();
          }
        });
      } else {
        afterRunnerQuery(runner, async (sql) => {
          if (/^update [\s\S]*learning_enrollments/u.test(sql)) {
            writerSeen = true;
            writerPid = runnerBackendPid(runner);
            await updateHeld.pause();
          }
        });
      }
      return runner;
    });
    const first = requestResult(
      organizationRequest(client, actor, enrollmentTarget, 'ARCHIVED', '0'),
    );
    void first.catch(() => undefined);
    let replay: Promise<Response> | undefined;
    try {
      await awaitTestLatch(updateHeld, first);
      if (writerPid === undefined) throw new Error('Expected duplicate-intent writer PID.');
      replay = requestResult(organizationRequest(client, actor, enrollmentTarget, 'ARCHIVED', '0'));
      void replay.catch(() => undefined);
      await awaitTestLatch(replayWaiting, replay);
      replayWaiting.release();
      await expectDatabaseBlock(database.source, null, writerPid, /^select/u);
      updateHeld.release();

      await expect(first).resolves.toMatchObject({ status: 200 });
      await expect(replay).resolves.toMatchObject({ status: 200 });
    } finally {
      updateHeld.release();
      replayWaiting.release();
      await Promise.allSettled([first, replay]);
      spy.mockRestore();
    }
    const archived = await first;
    const restoreHeld = testLatch();
    const duplicateRestoreWaiting = testLatch();
    const restoreOriginal = source.createQueryRunner.bind(source);
    let restoreWriterPid: number | undefined;
    let restoreWriterSeen = false;
    const restoreSpy = jest.spyOn(source, 'createQueryRunner').mockImplementation((mode) => {
      const runner = restoreOriginal(mode);
      if (restoreWriterSeen) {
        beforeRunnerQuery(runner, async (sql, parameters) => {
          if (
            /learning_enrollments[\s\S]*for update/u.test(sql) &&
            parameters.includes(enrollmentTarget)
          ) {
            await duplicateRestoreWaiting.pause();
          }
        });
      } else {
        afterRunnerQuery(runner, async (sql) => {
          if (/^update [\s\S]*learning_enrollments/u.test(sql)) {
            restoreWriterSeen = true;
            restoreWriterPid = runnerBackendPid(runner);
            await restoreHeld.pause();
          }
        });
      }
      return runner;
    });
    const restored = requestResult(
      organizationRequest(client, actor, enrollmentTarget, 'ACTIVE', '1'),
    );
    void restored.catch(() => undefined);
    let restoreReplay: Promise<Response> | undefined;
    try {
      await awaitTestLatch(restoreHeld, restored);
      if (restoreWriterPid === undefined) throw new Error('Expected duplicate-restore writer PID.');
      restoreReplay = requestResult(
        organizationRequest(client, actor, enrollmentTarget, 'ACTIVE', '1'),
      );
      void restoreReplay.catch(() => undefined);
      await awaitTestLatch(duplicateRestoreWaiting, restoreReplay);
      duplicateRestoreWaiting.release();
      await expectDatabaseBlock(database.source, null, restoreWriterPid, /^select/u);
      restoreHeld.release();
      await expect(restored).resolves.toMatchObject({ status: 200 });
      await expect(restoreReplay).resolves.toMatchObject({ status: 200 });
    } finally {
      restoreHeld.release();
      duplicateRestoreWaiting.release();
      await Promise.allSettled([restored, restoreReplay]);
      restoreSpy.mockRestore();
    }
    const restoredResponse = await restored;
    const restoredReplayResponse = await restoreReplay;
    const rearchived = await organizationRequest(
      client,
      actor,
      enrollmentTarget,
      'ARCHIVED',
      '2',
    ).expect(200);
    const staleUndo = await organizationRequest(
      client,
      actor,
      enrollmentTarget,
      'ACTIVE',
      '1',
    ).expect(409);

    expect((await replay).body.data).toEqual(archived.body.data);
    expect(restoredReplayResponse.body.data).toEqual(restoredResponse.body.data);
    expect(restoredResponse.body.data).toMatchObject({
      organizationState: 'ACTIVE',
      archivedAt: null,
      organizationVersion: '2',
    });
    expect(rearchived.body.data).toMatchObject({
      organizationState: 'ARCHIVED',
      organizationVersion: '3',
      archivedAt: expect.any(String),
    });
    expect(staleUndo.body).not.toHaveProperty('data');
    await expect(organizationRow(enrollmentTarget)).resolves.toEqual([
      { archived_at: expect.any(Date), organization_version: '3', status: 'ACTIVE' },
    ]);
  });

  it('retries an invalidated filtered Active snapshot and returns the post-retry page and count', async () => {
    const actor = await filteredReadTestActor();
    const firstCourse = await publishInitialFixture(database.source, []);
    const secondCourse = await publishInitialFixture(database.source, []);
    const firstTarget = await grant(database.source, captureFor(actor.id, firstCourse));
    const secondTarget = await grant(database.source, captureFor(actor.id, secondCourse));
    const client = request(app.getHttpServer());
    const baseline = await filteredLearningRequest(client, actor).expect(200);
    const firstPageTarget = baseline.body.data[0].enrollmentTarget as string;
    const remainingTarget = firstPageTarget === firstTarget ? secondTarget : firstTarget;
    const pageSelected = testLatch();
    const source = app.get(DataSource);
    const isolationStatements: string[] = [];
    let pagePaused = false;
    const original = source.createQueryRunner.bind(source);
    const spy = jest.spyOn(source, 'createQueryRunner').mockImplementation((mode) => {
      const runner = original(mode);
      afterRunnerQuery(runner, async (sql, parameters) => {
        if (sql.startsWith('set transaction isolation level repeatable read')) {
          isolationStatements.push(sql);
        }
        if (!pagePaused && ownedPageSelect(sql, parameters, actor.id)) {
          pagePaused = true;
          await pageSelected.pause();
        }
      });
      return runner;
    });
    const listed = requestResult(filteredLearningRequest(client, actor));
    void listed.catch(() => undefined);
    try {
      await awaitTestLatch(pageSelected, listed);
      await archiveOutsideReadSnapshot(firstPageTarget);
      pageSelected.release();

      const response = await listed;
      expect(response.status).toBe(200);
      expect(response.body.data).toHaveLength(1);
      expect(response.body.data[0].enrollmentTarget).toBe(remainingTarget);
      expect(response.body.meta.totalItems).toBe(1);
      expect(isolationStatements).toHaveLength(2);
      await expect(organizationRow(firstPageTarget)).resolves.toEqual([
        { archived_at: expect.any(Date), organization_version: '1', status: 'ACTIVE' },
      ]);
      await archiveOutsideReadSnapshot(remainingTarget);
    } finally {
      pageSelected.release();
      await Promise.allSettled([listed]);
      spy.mockRestore();
    }
  });

  it('returns 503 without a partial filtered page when both repeatable-read attempts invalidate', async () => {
    const actor = await filteredReadTestActor();
    const firstCourse = await publishInitialFixture(database.source, []);
    const secondCourse = await publishInitialFixture(database.source, []);
    const firstTarget = await grant(database.source, captureFor(actor.id, firstCourse));
    const secondTarget = await grant(database.source, captureFor(actor.id, secondCourse));
    const client = request(app.getHttpServer());
    const baseline = await filteredLearningRequest(client, actor).expect(200);
    const orderedTargets = (baseline.body.data as LearningResponseRow[]).map(
      ({ enrollmentTarget }) => enrollmentTarget,
    );
    expect(orderedTargets).toEqual(expect.arrayContaining([firstTarget, secondTarget]));
    const [firstOrderedTarget, secondOrderedTarget] = orderedTargets;
    if (firstOrderedTarget === undefined || secondOrderedTarget === undefined) {
      throw new Error('Expected two Active enrollments in the baseline page.');
    }
    const pageLatches: readonly [TestLatch, TestLatch] = [testLatch(), testLatch()];
    const source = app.get(DataSource);
    const isolationStatements: string[] = [];
    let selectedAttempt = 0;
    const original = source.createQueryRunner.bind(source);
    const spy = jest.spyOn(source, 'createQueryRunner').mockImplementation((mode) => {
      const runner = original(mode);
      afterRunnerQuery(runner, async (sql, parameters) => {
        if (sql.startsWith('set transaction isolation level repeatable read')) {
          isolationStatements.push(sql);
        }
        if (selectedAttempt < pageLatches.length && ownedPageSelect(sql, parameters, actor.id)) {
          const latch = pageLatches[selectedAttempt];
          if (latch === undefined) throw new Error('Expected a filtered-read retry latch.');
          selectedAttempt += 1;
          await latch.pause();
        }
      });
      return runner;
    });
    const listed = requestResult(filteredLearningRequest(client, actor));
    void listed.catch(() => undefined);
    try {
      await awaitTestLatch(pageLatches[0], listed);
      await archiveOutsideReadSnapshot(firstOrderedTarget);
      pageLatches[0].release();
      await awaitTestLatch(pageLatches[1], listed);
      await archiveOutsideReadSnapshot(secondOrderedTarget);
      pageLatches[1].release();

      const response = await listed;
      expect(response.status).toBe(503);
      expect(response.body.code).toBe('LEARNING_ORGANIZATION_UNAVAILABLE');
      expect(response.body).not.toHaveProperty('data');
      expect(isolationStatements).toHaveLength(2);
      await expect(organizationRow(firstOrderedTarget)).resolves.toEqual([
        { archived_at: expect.any(Date), organization_version: '1', status: 'ACTIVE' },
      ]);
      await expect(organizationRow(secondOrderedTarget)).resolves.toEqual([
        { archived_at: expect.any(Date), organization_version: '1', status: 'ACTIVE' },
      ]);
    } finally {
      pageLatches[0].release();
      pageLatches[1].release();
      await Promise.allSettled([listed]);
      spy.mockRestore();
    }
  });

  async function organizationRow(enrollmentTarget: string): Promise<unknown> {
    return database.source.query(
      `SELECT archived_at, organization_version::text, status
       FROM ${databaseSchema(database.source)}.learning_enrollments WHERE enrollment_id = $1`,
      [enrollmentTarget],
    );
  }

  async function archiveOutsideReadSnapshot(enrollmentTarget: string): Promise<void> {
    await database.source.query(
      `UPDATE ${databaseSchema(database.source)}.learning_enrollments
       SET archived_at = clock_timestamp(), organization_version = organization_version + 1
       WHERE enrollment_id = $1`,
      [enrollmentTarget],
    );
  }

  async function filteredReadTestActor(): Promise<LearningActor> {
    if (filteredReadActor === undefined) {
      filteredReadActor = await authenticateLearningActor(app, database.source);
    }
    return filteredReadActor;
  }
});

function filteredLearningRequest(client: Agent, actor: LearningActor): Test {
  return withIdentity(
    client.get('/api/v1/learning?organizationState=ACTIVE&page=1&limit=2'),
    actor,
  );
}

function ownedPageSelect(sql: string, parameters: readonly unknown[], actorId: string): boolean {
  return (
    /^select\b[\s\S]*\bfrom\s+[a-z0-9_.]*learning_enrollments\b[\s\S]*\border by\b/u.test(sql) &&
    parameters.includes(actorId)
  );
}

interface LearningResponseRow {
  readonly enrollmentTarget: string;
}

function organizationRequest(
  client: Agent,
  actor: LearningActor,
  enrollmentTarget: string,
  organizationState: OrganizationState,
  expectedOrganizationVersion: string,
): Test {
  return withIdentity(
    client.put(`/api/v1/learning/enrollments/${enrollmentTarget}/organization`),
    actor,
  ).send({ organizationState, expectedOrganizationVersion });
}

type OrganizationState = 'ACTIVE' | 'ARCHIVED';

async function grant(source: DataSource, input: FixtureCapture): Promise<string> {
  const result = await source.transaction((manager) =>
    LearningCapturedAcquisitionScopeFactory.withManager({
      manager,
    }).scope.grantCapturedAcquisition.grantCapturedAcquisition(input),
  );
  if (result.outcome !== 'CREATED') throw new Error('Expected a created Learning enrollment.');
  return result.enrollmentId;
}

function requestResult(requestAttempt: PromiseLike<Response>): Promise<Response> {
  return Promise.resolve(requestAttempt);
}

function runnerBackendPid(runner: QueryRunner): number {
  const candidate = (runner as unknown as { databaseConnection?: { processID?: unknown } })
    .databaseConnection?.processID;
  if (typeof candidate !== 'number')
    throw new Error('Expected a connected PostgreSQL backend PID.');
  return candidate;
}
