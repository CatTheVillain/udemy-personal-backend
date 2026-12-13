import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import type { INestApplication } from '@nestjs/common';
import request, { type Response, type Test } from 'supertest';
import type { EntityManager } from 'typeorm';

import { TypeOrmCatalogDirectFreeOfferRepository } from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-catalog-direct-free-offer.repository';
import {
  REVOKE_ACQUISITION_ACCESS_PORT,
  type RevokeAcquisitionAccessPort,
} from '../../src/modules/learning/application/contracts/revoke-acquisition.contracts';
import type { BindingCourse } from '../catalog/catalog-media-binding.fixture';
import { backendPid } from '../fixtures/catalog-publication-lock.fixture';
import {
  captureItems,
  connectionOf,
  insertCaptureMediaCourse,
  observeCapture,
  reserveCapture,
  type CaptureOrder,
} from './commerce-capture-media.fixture';
import { traceCapture } from './commerce-capture-media-trace.fixture';
import {
  addCourse,
  authenticate,
  postTerminal,
  reserveCurrentCart,
  signIn,
  TerminalDatabase,
  type ActorSession,
} from './commerce-terminal.fixture';

const now = '2030-02-03T04:05:06.789Z';
const courseLock = /catalog_courses[\s\S]+FOR (?:NO KEY )?UPDATE/iu;
const keyLock = /pg_advisory_xact_lock/iu;
const requests = 'learning_direct_free_acquisition_requests';

type Winner = 'paid' | 'free';
type FreeOutcomeKind = 'CREATED' | 'ALREADY_ENROLLED';

interface DbGate {
  readonly reached: Promise<number>;
  readonly pause: (manager: EntityManager) => Promise<void>;
  readonly release: () => void;
}

interface EnrollmentRow {
  readonly enrollment_id: string;
  readonly acquisition_id: string;
  readonly status: string;
  readonly direct_free_origin_key: string | null;
  readonly captured_order_id: string | null;
}

interface FreeOutcome {
  readonly enrollmentTarget: string;
  readonly courseId: string;
  readonly acquiredCourseRevisionId: string;
  readonly outcome: FreeOutcomeKind;
}

interface BlockingEdge {
  readonly pid: number;
  readonly query: string;
}

describe('BDF-001 direct free and frozen paid capture under contention', () => {
  let database: TerminalDatabase;
  let app: INestApplication;

  beforeAll(async () => {
    database = await TerminalDatabase.start();
    const version: unknown = await database.withFreshObserver((runner) =>
      runner.query('SHOW server_version'),
    );
    expect(version).toEqual([{ server_version: expect.stringMatching(/^18\.4(?:\s|$)/u) }]);
    process.stdout.write(
      `BDF-001 orders PostgreSQL ${JSON.stringify(version)} schema=${database.schemaName}\n`,
    );
  });

  beforeEach(async () => {
    app = await database.startApplication(() => now);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await app?.close();
  });

  afterAll(async () => {
    await database?.stop();
  });

  it.each<Winner>(['paid', 'free'])(
    'DF-AC-03 %s-first settles the original mixed reservation and preserves target-specific Learning history',
    async (winner) => {
      const course = await insertCaptureMediaCourse(database);
      const order = await reserveCapture(database, app, course);
      const lines = await frozenLines(database, order.orderId);
      const items = await captureItems(database, order.orderId);
      const zeroItem = items.find((item) => item.course_id === course.courseId);
      if (zeroItem === undefined) throw new Error('Expected the frozen zero position.');
      expect(items).toHaveLength(2);
      expect(lines).toEqual(
        items.map((item) => ({
          id: item.id,
          course_id: item.course_id,
          course_revision_id: item.course_revision_id,
          unit_price_minor_units: item.id === zeroItem.id ? 0 : 25,
          line_total_minor_units: item.id === zeroItem.id ? 0 : 25,
          quantity: 1,
          currency_code: 'USD',
          position: expect.any(Number),
        })),
      );
      const before = await observeCapture(database, order);
      expect(before).toMatchObject({
        order_row: { status: 'RESERVED', total_minor_units: 25 },
        funding: { available_minor_units: 75, held_minor_units: 25, captured_minor_units: 0 },
        reservation: { state: 'RESERVED', held_minor_units: 25 },
        enrollments: [],
        outbox: [],
        seals: [],
        bindings: [],
      });
      const commerceBefore = await commerceState(database, order.actor.id);
      const origReceipt = (await database.receipts(order.actor.id)).find(
        (receipt) => receipt.operation === 'RESERVE',
      );
      if (origReceipt === undefined) throw new Error('Expected the original Reserve receipt.');
      expect(JSON.parse(origReceipt.frozen_payload_json)).toMatchObject({
        kind: 'RESERVE_SUCCESS',
        orderId: order.orderId,
        totalMinorUnits: 25,
        reservation: { reservationId: order.reservationId, capturedAt: null },
        items: items.map((item) => ({
          courseId: item.course_id,
          courseRevisionId: item.course_revision_id,
          lineTotalMinorUnits: item.id === zeroItem.id ? 0 : 25,
        })),
      });

      const freeKey = randomUUID();
      const captureKey = randomUUID();
      const freeCall = (): Test => postFree(app, order.actor, course.courseId, freeKey);
      const captureCall = (): Test =>
        postTerminal(app, order.actor, order.orderId, 'capture', captureKey);
      const gate = transactionGate();
      const afterFreeCommit = winner === 'free' ? transactionGate() : undefined;
      const trace = traceCapture({
        beforeGrant: async (manager) => {
          if (trace.grants.length === 0) await (afterFreeCommit ?? gate).pause(manager);
        },
        afterSeal: async ({ manager, input, result }) => {
          if (winner === 'free' && trace.seals.length === 1) {
            expect(input.catalogSnapshotId).toBe(course.catalogSnapshotId);
            expect(result.kind).toBe('SEALED');
            await gate.pause(manager);
          }
        },
      });
      const leading = trackRequest(
        (winner === 'paid' ? captureCall() : freeCall()).then((response) => response),
      );
      let following: Promise<Response> | undefined;
      let free: Response;
      let captured: Response;
      try {
        const blocker = await gate.reached;
        expect(await observeCapture(database, order)).toEqual(before);
        expect(await commerceState(database, order.actor.id)).toEqual(commerceBefore);
        expect(await enrollments(database, order.actor.id, course.courseId)).toEqual([]);
        await expectFreeRows(database, order.actor.id, []);
        following = trackRequest(
          (winner === 'paid' ? freeCall() : captureCall()).then((response) => response),
        );
        await waitBehind(database, blocker, courseLock);
        gate.release();
        if (afterFreeCommit !== undefined) {
          await afterFreeCommit.reached;
          const afterFree = freeOutcome(await leading, course, 'CREATED');
          await expectFreeRows(database, order.actor.id, [saved(freeKey, afterFree)]);
          expect(await commerceState(database, order.actor.id)).toEqual(commerceBefore);
          expect(await frozenLines(database, order.orderId)).toEqual(lines);
          expect(await observeCapture(database, order)).toEqual({
            ...before,
            seals: [expect.objectContaining({ catalog_snapshot_id: course.catalogSnapshotId })],
            bindings: [expect.objectContaining({ catalog_snapshot_id: course.catalogSnapshotId })],
          });
          afterFreeCommit.release();
        }
        [free, captured] =
          winner === 'paid'
            ? await Promise.all([following, leading])
            : await Promise.all([leading, following]);
      } finally {
        gate.release();
        afterFreeCommit?.release();
        await Promise.allSettled(following === undefined ? [leading] : [leading, following]);
      }

      expect(captured.status).toBe(200);
      expect(captured.body).toEqual({
        data: {
          orderId: order.orderId,
          reservationId: order.reservationId,
          status: 'CAPTURED',
          currencyCode: 'USD',
          totalMinorUnits: 25,
          capturedAt: now,
          releasedAt: null,
          expiredAt: null,
        },
      });
      const result = freeOutcome(free, course, winner === 'paid' ? 'ALREADY_ENROLLED' : 'CREATED');
      const observed = await observeCapture(database, order);
      expect(observed).toMatchObject({
        order_row: { status: 'CAPTURED', total_minor_units: 25 },
        attempt: { state: 'CAPTURED' },
        reservation: { id: order.reservationId, held_minor_units: 25, state: 'CAPTURED' },
        funding: { available_minor_units: 75, held_minor_units: 0, captured_minor_units: 25 },
        seals: [...order.revisions].sort().map((id) => ({ catalog_snapshot_id: id })),
        bindings: [
          { catalog_snapshot_id: course.catalogSnapshotId, content_ref: course.lesson.contentRef },
        ],
        deliveries: [],
      });
      expect(observed.enrollments).toEqual(
        expect.arrayContaining(
          items.map((item) =>
            expect.objectContaining({
              acquisition_id: item.id,
              course_id: item.course_id,
              acquired_course_revision_id: item.course_revision_id,
              learner_id: order.actor.id,
              captured_order_id: order.orderId,
              captured_attempt_reservation_id: order.reservationId,
              captured_at: '2030-02-03T04:05:06.789+00:00',
              direct_free_origin_key: null,
              status: 'ACTIVE',
            }),
          ),
        ),
      );
      expect(observed.enrollments).toHaveLength(2);
      expect(observed.outbox).toEqual([
        expect.objectContaining({
          order_id: order.orderId,
          state: 'PENDING',
          payload_version: 1,
          attempt_count: 0,
        }),
      ]);
      const terminal = await database.graph(order.orderId);
      const [outbox] = terminal.outbox;
      if (outbox === undefined) throw new Error('Expected one capture outbox event.');
      expect(JSON.parse(outbox.payload_json)).toEqual({
        schemaVersion: 1,
        eventId: outbox.id,
        orderId: order.orderId,
        actorId: order.actor.id,
        currencyCode: 'USD',
        totalMinorUnits: 25,
        capturedAt: now,
      });
      const receipts = await database.receipts(order.actor.id);
      expect(receipts).toHaveLength(2);
      expect(receipts).toContainEqual(origReceipt);
      const captureReceipt = receipts.find((receipt) => receipt.idempotency_key === captureKey);
      expect(captureReceipt).toMatchObject({ operation: 'CAPTURE', state: 'COMPLETED' });
      expect(JSON.parse(captureReceipt?.frozen_payload_json ?? 'null')).toMatchObject({
        kind: 'CAPTURE_SUCCESS',
        orderId: order.orderId,
        totalMinorUnits: 25,
        reservation: {
          reservationId: order.reservationId,
          capturedAt: now,
          accountId: terminal.account_id,
        },
      });
      expect(await frozenLines(database, order.orderId)).toEqual(lines);

      const rows = await enrollments(database, order.actor.id, course.courseId);
      const paid = rows.find((row) => row.acquisition_id === zeroItem.id);
      if (paid === undefined) throw new Error('Expected original item-ID paid grant.');
      const freeRow = rows.find((row) => row.direct_free_origin_key === freeKey);
      expect(trace.seals.map(({ result: seal }) => seal.kind).sort()).toEqual(
        winner === 'paid' ? ['SEALED', 'SEALED'] : ['ALREADY_SEALED', 'SEALED', 'SEALED'],
      );
      const savedResults = [saved(freeKey, result)];
      await expectFreeRows(database, order.actor.id, savedResults);
      if (winner === 'free') {
        expect(rows).toHaveLength(2);
        expect(freeRow).toMatchObject({ enrollment_id: result.enrollmentTarget, status: 'ACTIVE' });
        if (freeRow === undefined) throw new Error('Expected a separate free-origin grant.');
        expect(freeRow.acquisition_id).not.toBe(paid.acquisition_id);
        expect(freeRow.enrollment_id).not.toBe(paid.enrollment_id);
        const commerceCaptured = await commerceState(database, order.actor.id);
        const reuseKey = randomUUID();
        const reused = freeOutcome(
          await postFree(app, order.actor, course.courseId, reuseKey),
          course,
          'ALREADY_ENROLLED',
        );
        expect(reused.enrollmentTarget).toBe(freeRow.enrollment_id);
        savedResults.push(saved(reuseKey, reused));
        await expectFreeRows(database, order.actor.id, savedResults);
        expect(trace.sealInputs).toHaveLength(3);
        expect(await observeCapture(database, order)).toEqual(observed);
        expect(await commerceState(database, order.actor.id)).toEqual(commerceCaptured);
        expect(await enrollments(database, order.actor.id, course.courseId)).toEqual(rows);

        const completedAt = await completeProgress(app, order.actor, freeRow.enrollment_id, course);
        await expectProgress(app, order.actor, paid.enrollment_id, course, completedAt);
        await expectProgressTuple(database, order.actor, course, completedAt);
        await expect(revoke(app, freeRow.acquisition_id, order.orderId)).resolves.toEqual({
          enrollmentId: null,
          outcome: 'NOT_FOUND',
        });
        expect(await enrollments(database, order.actor.id, course.courseId)).toEqual(rows);
        await expect(revoke(app, paid.acquisition_id, order.orderId)).resolves.toEqual({
          enrollmentId: paid.enrollment_id,
          outcome: 'REVOKED',
        });
        expect(await enrollments(database, order.actor.id, course.courseId)).toEqual(
          rows.map((row) =>
            row.enrollment_id === paid.enrollment_id ? { ...row, status: 'REVOKED' } : row,
          ),
        );
        await authenticate(
          request(app.getHttpServer()).get(progressPath(paid.enrollment_id, course)),
          order.actor,
        ).expect(404);
        await expectProgress(app, order.actor, freeRow.enrollment_id, course, completedAt);
        await expectProgressTuple(database, order.actor, course, completedAt);
        const replay = await freeCall().expect(200);
        expect(replay.body.data).toEqual(result);
      } else {
        expect(rows).toEqual([
          expect.objectContaining({
            enrollment_id: result.enrollmentTarget,
            status: 'ACTIVE',
            direct_free_origin_key: null,
          }),
        ]);
        const completedAt = await completeProgress(app, order.actor, paid.enrollment_id, course);
        await expect(revoke(app, paid.acquisition_id, order.orderId)).resolves.toEqual({
          enrollmentId: paid.enrollment_id,
          outcome: 'REVOKED',
        });
        const revoked = await freeCall().expect(409);
        expect(revoked.body.code).toBe('direct_free_acquisition_revoked');
        expect(await enrollments(database, order.actor.id, course.courseId)).toEqual([
          { ...paid, status: 'REVOKED' },
        ]);
        await expectProgressTuple(database, order.actor, course, completedAt);
      }
      await expectFreeRows(database, order.actor.id, savedResults);
      expect(await database.receipts(order.actor.id)).toEqual(receipts);
      expect(await frozenLines(database, order.orderId)).toEqual(lines);
    },
  );

  it('DF-AC-03 serializes same and different keys, then replays the discarded response after offer removal', async () => {
    const course = await insertCaptureMediaCourse(database);
    const actor = await signIn(app);
    const originalKey = randomUUID();
    const secondKey = randomUUID();
    const commerce = await commerceState(database, actor.id);
    const gate = transactionGate();
    const offer = jest.spyOn(TypeOrmCatalogDirectFreeOfferRepository.prototype, 'resolve');
    const trace = traceCapture({
      afterSeal: async ({ manager, result }) => {
        expect(result.kind).toBe('SEALED');
        await gate.pause(manager);
      },
    });

    // Capture only the status of the original call, modelling a client without its response body.
    const first = trackRequest(
      postFree(app, actor, course.courseId, originalKey).then((response) => response.status),
    );
    const followers: Promise<Response>[] = [];
    try {
      const blocker = await gate.reached;
      await expectFreeRows(database, actor.id, []);
      expect(await enrollments(database, actor.id, course.courseId)).toEqual([]);
      expect(await sealCount(database, course)).toBe(0);

      // The same-key follower stays blocked during both observations. Share one budget below 3s.
      const deadline = performance.now() + 2_500;
      const same = trackRequest(
        postFree(app, actor, course.courseId, originalKey).then((response) => response),
      );
      followers.push(same);
      const sameKeyPid = await waitBehind(database, blocker, keyLock, deadline);
      const different = trackRequest(
        postFree(app, actor, course.courseId, secondKey).then((response) => response),
      );
      followers.push(different);
      const differentKeyPid = await waitBehind(database, blocker, courseLock, deadline);
      gate.release();
      expect(differentKeyPid).not.toBe(sameKeyPid);

      const [createdStatus, replay, reuse] = await Promise.all([first, same, different]);
      expect(createdStatus).toBe(201);
      const preserved = freeOutcome(replay, course, 'CREATED', 200);
      const reused = freeOutcome(reuse, course, 'ALREADY_ENROLLED');
      expect(reused.enrollmentTarget).toBe(preserved.enrollmentTarget);
      await expectFreeRows(database, actor.id, [
        saved(originalKey, preserved),
        saved(secondKey, reused),
      ]);
      expect(await enrollments(database, actor.id, course.courseId)).toEqual([
        {
          enrollment_id: preserved.enrollmentTarget,
          acquisition_id: expect.any(String),
          direct_free_origin_key: originalKey,
          captured_order_id: null,
          status: 'ACTIVE',
        },
      ]);
      expect(offer).toHaveBeenCalledTimes(2);
      expect(trace.sealInputs).toHaveLength(1);
      expect(await sealCount(database, course)).toBe(1);

      await database.source.query(
        `UPDATE "${database.schemaName}".catalog_courses
            SET current_published_revision_id = NULL WHERE id = $1`,
        [course.courseId],
      );
      const noLongerOffered = await postFree(app, actor, course.courseId, randomUUID()).expect(404);
      expect(noLongerOffered.body.code).toBe('RESOURCE_NOT_FOUND');
      expect(offer).toHaveBeenCalledTimes(3);

      const afterLoss = await postFree(app, actor, course.courseId, originalKey).expect(200);
      expect(afterLoss.body.data).toEqual(preserved);
      expect(offer).toHaveBeenCalledTimes(3);
      expect(trace.sealInputs).toHaveLength(1);
      expect(await sealCount(database, course)).toBe(1);
      await expectFreeRows(database, actor.id, [
        saved(originalKey, preserved),
        saved(secondKey, reused),
      ]);
      expect(await commerceState(database, actor.id)).toEqual(commerce);
    } finally {
      gate.release();
      await Promise.allSettled([first, ...followers]);
    }
  });

  it('DF-AC-03 real 3s terminal-write lock timeout rolls back an already written speculative seal', async () => {
    const course = await insertCaptureMediaCourse(database);
    const actor = await signIn(app);
    const key = randomUUID();
    const commerce = await commerceState(database, actor.id);
    const scope = `"${database.schemaName}"`;
    const trace = traceCapture({
      afterSeal: async ({ input, manager, result }) => {
        expect(input.catalogSnapshotId).toBe(course.catalogSnapshotId);
        expect(result.kind).toBe('SEALED');
        await expect(manager.query('SHOW lock_timeout')).resolves.toEqual([{ lock_timeout: '3s' }]);
        await expect(
          manager.query(
            `SELECT catalog_snapshot_id FROM ${scope}.catalog_media_binding_seals
              WHERE catalog_snapshot_id = $1`,
            [course.catalogSnapshotId],
          ),
        ).resolves.toEqual([{ catalog_snapshot_id: course.catalogSnapshotId }]);
        await expect(
          manager.query(
            `SELECT catalog_snapshot_id FROM ${scope}.catalog_media_bindings
              WHERE catalog_snapshot_id = $1`,
            [course.catalogSnapshotId],
          ),
        ).resolves.toEqual([{ catalog_snapshot_id: course.catalogSnapshotId }]);
      },
    });

    await database.withFreshObserver(async (blocker) => {
      await blocker.startTransaction('READ COMMITTED');
      await blocker.query(`LOCK TABLE ${scope}.${requests} IN SHARE MODE`);
      const pid = await backendPid(blocker);
      const started = performance.now();
      const pending = trackRequest(
        postFree(app, actor, course.courseId, key).then((response) => response),
      );
      try {
        await waitBehind(database, pid, new RegExp(`INSERT INTO[\\s\\S]*${requests}`, 'iu'));
        expect(trace.seals).toHaveLength(1);
        const response = await pending;
        const elapsedMs = Math.round(performance.now() - started);
        expect(elapsedMs).toBeGreaterThanOrEqual(2800);
        expect(response.status).toBe(503);
        expect(response.body.code).toBe('direct_free_temporarily_unavailable');
        expect(blocker.isTransactionActive).toBe(true);
        process.stdout.write(`BDF-001 terminal lock timeout elapsed=${elapsedMs}ms\n`);
        await expectFreeRows(database, actor.id, []);
        expect(await enrollments(database, actor.id, course.courseId)).toEqual([]);
        expect(await sealCount(database, course)).toBe(0);
        expect(await commerceState(database, actor.id)).toEqual(commerce);
        // The timed-out operation released Course while the original table blocker remains held.
        await expect(
          blocker.query(`SELECT id FROM ${scope}.catalog_courses WHERE id = $1 FOR UPDATE NOWAIT`, [
            course.courseId,
          ]),
        ).resolves.toEqual([{ id: course.courseId }]);
      } finally {
        try {
          await blocker.rollbackTransaction();
        } finally {
          await Promise.allSettled([pending]);
        }
      }
    });

    const recovered = freeOutcome(
      await postFree(app, actor, course.courseId, key),
      course,
      'CREATED',
    );
    expect(trace.seals).toHaveLength(2);
    await expectFreeRows(database, actor.id, [saved(key, recovered)]);
    expect(await sealCount(database, course)).toBe(1);
    expect(await enrollments(database, actor.id, course.courseId)).toHaveLength(1);
    expect(await commerceState(database, actor.id)).toEqual(commerce);
  });

  it('DF-AC-03 reuses the lowest paid target and never retargets a revoked terminal result', async () => {
    const course = await insertCaptureMediaCourse(database);
    const first = await reserveCapture(database, app, course);
    await postTerminal(app, first.actor, first.orderId, 'capture').expect(200);
    const positive = await database.currentCart.publish(25);
    await addCourse(app, first.actor, course.courseId).expect(201);
    await addCourse(app, first.actor, positive.courseId).expect(201);
    const reserve = await reserveCurrentCart(app, first.actor).expect(201);
    const secondOrderId: unknown = reserve.body.data.orderId;
    if (typeof secondOrderId !== 'string') throw new Error('Expected a second reserved order ID.');
    await postTerminal(app, first.actor, secondOrderId, 'capture').expect(200);

    const [lowest, remaining] = await enrollments(database, first.actor.id, course.courseId);
    if (lowest === undefined || lowest.captured_order_id === null || remaining === undefined)
      throw new Error('Expected paid multiplicity.');
    expect(lowest.enrollment_id < remaining.enrollment_id).toBe(true);
    const key = randomUUID();
    const otherKey = randomUUID();
    const firstUse = freeOutcome(
      await postFree(app, first.actor, course.courseId, key),
      course,
      'ALREADY_ENROLLED',
    );
    expect(firstUse.enrollmentTarget).toBe(lowest.enrollment_id);
    await expect(revoke(app, lowest.acquisition_id, lowest.captured_order_id)).resolves.toEqual({
      enrollmentId: lowest.enrollment_id,
      outcome: 'REVOKED',
    });
    const conflict = await postFree(app, first.actor, course.courseId, key).expect(409);
    expect(conflict.body.code).toBe('direct_free_acquisition_revoked');
    const secondUse = freeOutcome(
      await postFree(app, first.actor, course.courseId, otherKey),
      course,
      'ALREADY_ENROLLED',
    );
    expect(secondUse.enrollmentTarget).toBe(remaining.enrollment_id);
    await expectFreeRows(database, first.actor.id, [
      saved(key, firstUse),
      saved(otherKey, secondUse),
    ]);
    expect(await enrollments(database, first.actor.id, course.courseId)).toEqual([
      { ...lowest, status: 'REVOKED' },
      remaining,
    ]);
  });
});

function postFree(app: INestApplication, actor: ActorSession, courseId: string, key: string): Test {
  return authenticate(
    request(app.getHttpServer()).post('/api/v1/learning/direct-free-acquisitions'),
    actor,
  )
    .set('Idempotency-Key', key)
    .send({ courseId })
    .timeout({ deadline: 15_000 });
}

function freeOutcome(
  response: Response,
  course: BindingCourse,
  outcome: FreeOutcomeKind,
  status = outcome === 'CREATED' ? 201 : 200,
): FreeOutcome {
  expect(response.status).toBe(status);
  const enrollmentTarget: unknown = response.body.data?.enrollmentTarget;
  if (typeof enrollmentTarget !== 'string') throw new Error('Expected an enrollmentTarget UUID.');
  const data = {
    enrollmentTarget,
    courseId: course.courseId,
    acquiredCourseRevisionId: course.catalogSnapshotId,
    outcome,
  };
  expect(response.body.data).toEqual(data);
  return data;
}

function transactionGate(): DbGate {
  let arrive = (_pid: number): void => {};
  let release = (): void => {};
  const reached = new Promise<number>((resolve) => {
    arrive = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    get reached(): Promise<number> {
      return Promise.race([
        reached,
        delay(8_000, undefined, { ref: false }).then(() => {
          throw new Error('The leading transaction did not reach the gate.');
        }),
      ]);
    },
    pause: async (manager) => {
      arrive((await connectionOf(manager)).pid);
      await released;
    },
    release,
  };
}

function trackRequest<Value>(request: Promise<Value>): Promise<Value> {
  // Handle early rejection during the database observations. Callers still await the original.
  void request.catch(() => undefined);
  return request;
}

function waitBehind(
  database: TerminalDatabase,
  blocker: number,
  sql: RegExp,
  deadline = performance.now() + 2_500,
): Promise<number> {
  return database.withFreshObserver(async (observer) => {
    const observerPid = await backendPid(observer);
    while (performance.now() < deadline) {
      const waiting = await observer.manager.query<BlockingEdge[]>(
        `SELECT pid, query FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND $1 = ANY(pg_blocking_pids(pid))`,
        [blocker],
      );
      const edge = waiting.find(({ query }) => sql.test(query));
      if (edge !== undefined && performance.now() < deadline) {
        expect(new Set([edge.pid, blocker, observerPid]).size).toBe(3);
        process.stdout.write(
          `BDF-001 lock ${sql} waiter=${edge.pid} blocker=${blocker} observer=${observerPid}\n`,
        );
        return edge.pid;
      }
      await delay(20);
    }
    throw new Error(`No distinct session reached ${sql} behind PID ${blocker}.`);
  });
}

function enrollments(
  database: TerminalDatabase,
  learnerId: string,
  courseId: string,
): Promise<EnrollmentRow[]> {
  return database.withFreshObserver((observer) =>
    observer.manager.query<EnrollmentRow[]>(
      `SELECT enrollment_id, acquisition_id, direct_free_origin_key, captured_order_id, status
        FROM "${database.schemaName}".learning_enrollments
        WHERE learner_id = $1 AND course_id = $2 ORDER BY enrollment_id`,
      [learnerId, courseId],
    ),
  );
}

interface FreeRow {
  readonly idempotency_key: string;
  readonly enrollment_id: string;
  readonly course_id: string;
  readonly acquired_course_revision_id: string;
  readonly outcome: FreeOutcomeKind;
}

function saved(key: string, result: FreeOutcome): FreeRow {
  return {
    idempotency_key: key,
    enrollment_id: result.enrollmentTarget,
    course_id: result.courseId,
    acquired_course_revision_id: result.acquiredCourseRevisionId,
    outcome: result.outcome,
  };
}

async function expectFreeRows(
  database: TerminalDatabase,
  learnerId: string,
  expected: readonly FreeRow[],
): Promise<void> {
  const rows: unknown = await database.withFreshObserver((observer) =>
    observer.query(
      `SELECT idempotency_key, enrollment_id, course_id, acquired_course_revision_id, outcome
        FROM "${database.schemaName}".${requests} WHERE learner_id = $1 ORDER BY idempotency_key`,
      [learnerId],
    ),
  );
  expect(rows).toEqual(
    [...expected].sort((a, b) => a.idempotency_key.localeCompare(b.idempotency_key)),
  );
}

function frozenLines(database: TerminalDatabase, orderId: string): Promise<unknown> {
  return database.withFreshObserver((runner) =>
    runner.query(
      `SELECT id, course_id, course_revision_id, unit_price_minor_units, line_total_minor_units,
              quantity, currency_code, position
         FROM "${database.schemaName}".commerce_order_items
         WHERE order_id = $1 ORDER BY course_id`,
      [orderId],
    ),
  );
}

function commerceState(database: TerminalDatabase, actorId: string): Promise<unknown> {
  const schema = `"${database.schemaName}"`;
  return database.withFreshObserver((runner) =>
    runner.query(
      `SELECT
         (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM ${schema}.commerce_orders r WHERE r.actor_id = $1) AS orders,
         (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM ${schema}.commerce_receipts r WHERE r.actor_id = $1) AS receipts,
         (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM ${schema}.commerce_funding_accounts r WHERE r.actor_id = $1) AS funding,
         (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM ${schema}.commerce_outbox_events r
          JOIN ${schema}.commerce_orders o ON o.id = r.order_id WHERE o.actor_id = $1) AS outbox`,
      [actorId],
    ),
  );
}

interface SealCount {
  readonly seals: number;
  readonly bindings: number;
}

async function sealCount(database: TerminalDatabase, course: BindingCourse): Promise<number> {
  const schema = `"${database.schemaName}"`;
  const [row] = await database.withFreshObserver((runner) =>
    runner.manager.query<SealCount[]>(
      `SELECT
         (SELECT count(*)::int FROM ${schema}.catalog_media_binding_seals WHERE catalog_snapshot_id = $1) AS seals,
         (SELECT count(*)::int FROM ${schema}.catalog_media_bindings WHERE catalog_snapshot_id = $1) AS bindings`,
      [course.catalogSnapshotId],
    ),
  );
  if (row === undefined) throw new Error('Expected the CMB effects aggregate.');
  expect(row.bindings).toBe(row.seals);
  return row.seals;
}

function revoke(app: INestApplication, acquisitionId: string, sourceOrderId: string) {
  return app
    .get<RevokeAcquisitionAccessPort>(REVOKE_ACQUISITION_ACCESS_PORT)
    .revokeAcquisitionAccess({
      acquisitionId,
      sourceOrderId,
      sourceEventId: randomUUID(),
      revokedAt: '2030-02-04T04:05:06.789Z',
    });
}

function progressPath(target: string, course: BindingCourse): string {
  return `/api/v1/learning/enrollments/${target}/lessons/${course.lesson.stableLessonId}/progress`;
}

async function completeProgress(
  app: INestApplication,
  actor: ActorSession,
  enrollmentId: string,
  course: BindingCourse,
): Promise<string> {
  const response = await authenticate(
    request(app.getHttpServer()).put(progressPath(enrollmentId, course)),
    actor,
  )
    .send({ completed: true })
    .expect(200);
  const completedAt: unknown = response.body.data?.completedAt;
  if (typeof completedAt !== 'string') throw new Error('Expected completedAt timestamp.');
  expect(new Date(completedAt).toISOString()).toBe(completedAt);
  return completedAt;
}

async function expectProgress(
  app: INestApplication,
  actor: ActorSession,
  enrollmentId: string,
  course: BindingCourse,
  completedAt: string,
): Promise<void> {
  const response = await authenticate(
    request(app.getHttpServer()).get(progressPath(enrollmentId, course)),
    actor,
  ).expect(200);
  expect(response.body.data).toEqual({
    enrollmentTarget: enrollmentId,
    stableLessonId: course.lesson.stableLessonId,
    completedAt,
  });
}

async function expectProgressTuple(
  database: TerminalDatabase,
  actor: ActorSession,
  course: BindingCourse,
  completedAt: string,
): Promise<void> {
  const rows: unknown = await database.withFreshObserver((runner) =>
    runner.query(
      `SELECT learner_id, acquired_course_revision_id, stable_lesson_id, completed_at
       FROM "${database.schemaName}".learning_lesson_progress WHERE learner_id = $1`,
      [actor.id],
    ),
  );
  expect(rows).toEqual([
    {
      learner_id: actor.id,
      acquired_course_revision_id: course.catalogSnapshotId,
      stable_lesson_id: course.lesson.stableLessonId,
      completed_at: new Date(completedAt),
    },
  ]);
}
