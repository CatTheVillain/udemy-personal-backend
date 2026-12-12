import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import type { Response } from 'supertest';
import type { EntityManager } from 'typeorm';

import { CatalogMediaBindingUnavailableError } from '../../src/modules/catalog/application/contracts/catalog-media-binding.contracts';
import { CatalogMediaBindingRollbackSentinel } from '../../src/modules/catalog/application/services/catalog-media-binding-rollback';
import { TypeOrmMediaCatalogBindingFactory } from '../../src/modules/media/infrastructure/persistence/typeorm-media-catalog-binding.factory';
import { insertLaterPublication } from '../catalog/catalog-media-binding.fixture';
import {
  arrangeNoncanonicalStoredOrder,
  bindingDatabase,
  captureItems,
  connectionOf,
  expectCourseBlocking,
  expectSealBlocking,
  expectOpaqueFailure,
  insertCaptureMediaCourse,
  observeCapture,
  reserveCapture,
  seedRevokedEnrollment,
  type CaptureOrder,
} from './commerce-capture-media.fixture';
import {
  faultAfterEffect,
  traceCapture,
  type CaptureFaultStage,
} from './commerce-capture-media-trace.fixture';
import { postTerminal, TerminalDatabase } from './commerce-terminal.fixture';

const now = '2030-02-03T04:05:06.789Z';
const directCategories = ['REPOSITORY_FAILURE', 'LOCK_FAILURE', 'MAPPER_FAILURE'] as const;
const storageFaults: readonly CaptureFaultStage[] = [
  'ledger movement',
  'reservation transition',
  'settlement attempt transition',
  'order transition',
  'receipt completion',
  'outbox insertion',
];

describe('Commerce capture with Catalog Media bindings', () => {
  let database: TerminalDatabase;
  let app: INestApplication;
  const businessClock = jest.fn(() => now);

  beforeAll(async () => {
    database = await TerminalDatabase.start();
  });

  beforeEach(async () => {
    app = await database.startApplication(businessClock);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    businessClock.mockClear();
    await app?.close();
  });

  afterAll(async () => {
    await database?.stop();
  });

  it('seals canonical immutable revisions in the capture transaction before the first Learning grant and replays with zero effects', async () => {
    const target = await insertCaptureMediaCourse(database);
    const order = await reserveCapture(database, app, target);
    await arrangeNoncanonicalStoredOrder(database, order);
    const later = await insertLaterPublication(bindingDatabase(database), target);
    const foreign = await insertCaptureMediaCourse(database);
    const observedRevisions = [
      ...order.revisions,
      later.catalogSnapshotId,
      foreign.catalogSnapshotId,
    ];
    const before = await observeCapture(database, order, observedRevisions);
    expect(before).toMatchObject({
      order_row: { status: 'RESERVED' },
      funding: { available_minor_units: 75, held_minor_units: 25, captured_minor_units: 0 },
      enrollments: [],
      outbox: [],
      bindings: [],
      seals: [],
    });
    const trace = traceCapture({
      beforeSeal: ({ manager }) => {
        expect(trace.historicalLocks).toEqual([manager]);
      },
      beforeGrant: async (manager) => {
        expect(trace.seals.map((seal) => seal.input.catalogSnapshotId)).toEqual(order.revisions);
        expect(trace.seals.every((seal) => seal.manager === manager)).toBe(true);
        const available: unknown = await manager.query(
          `SELECT catalog_snapshot_id FROM "${database.schemaName}".catalog_media_binding_seals
           WHERE catalog_snapshot_id = ANY($1::uuid[]) ORDER BY catalog_snapshot_id`,
          [order.revisions],
        );
        expect(available).toEqual(
          [...order.revisions].sort().map((id) => ({ catalog_snapshot_id: id })),
        );
        // A newly connected observer cannot see any seal or terminal effect before commit.
        expect(await observeCapture(database, order, observedRevisions)).toEqual(before);
      },
    });
    const key = randomUUID();
    const first = await postTerminal(app, order.actor, order.orderId, 'capture', key).expect(200);
    expect(first.body).toEqual({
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
    expect(trace.scopeCalls).toHaveBeenCalledTimes(1);
    expect(trace.bindingManagers).toHaveLength(1);
    expect(trace.learningManagers).toHaveLength(1);
    expect(trace.bindingManagers[0]).toBe(trace.managers[0]);
    expect(trace.learningManagers[0]).toBe(trace.managers[0]);
    expect(trace.seals.map((seal) => seal.result.kind)).toEqual(['SEALED', 'SEALED']);
    const items = await captureItems(database, order.orderId);
    expect(trace.grants.map((grant) => grant.input)).toEqual(
      expect.arrayContaining(
        items.map((item) => ({
          acquisitionId: item.id,
          learnerId: order.actor.id,
          courseId: item.course_id,
          acquiredCourseRevisionId: item.course_revision_id,
          capturedOrderId: order.orderId,
          capturedAttemptReservationId: order.reservationId,
          capturedAt: now,
        })),
      ),
    );
    expect(trace.grants).toHaveLength(items.length);
    const committed = await observeCapture(database, order, observedRevisions);
    expect(committed).toMatchObject({
      order_row: { status: 'CAPTURED' },
      attempt: { state: 'CAPTURED' },
      reservation: { state: 'CAPTURED' },
      funding: { available_minor_units: 75, held_minor_units: 0, captured_minor_units: 25 },
      bindings: [
        { catalog_snapshot_id: target.catalogSnapshotId, content_ref: target.lesson.contentRef },
      ],
      seals: [...order.revisions].sort().map((id) => ({ catalog_snapshot_id: id })),
      outbox: [{ order_id: order.orderId, state: 'PENDING', attempt_count: 0 }],
      deliveries: [],
    });
    expect(committed.enrollments).toEqual(
      expect.arrayContaining(
        items.map((item) =>
          expect.objectContaining({
            acquired_course_revision_id: item.course_revision_id,
            acquisition_id: item.id,
            status: 'ACTIVE',
          }),
        ),
      ),
    );
    expect(committed.enrollments).toHaveLength(2);
    expect(committed.receipts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ operation: 'CAPTURE', state: 'COMPLETED', idempotency_key: key }),
      ]),
    );

    const clockCalls = businessClock.mock.calls.length;
    jest.restoreAllMocks();
    const calls = traceCapture({
      beforeSeal: () => {
        throw new Error('Completed replay invoked CMB.');
      },
      beforeGrant: () => {
        throw new Error('Completed replay invoked Learning.');
      },
      afterScope: (scope) => {
        jest
          .spyOn(scope.orders, 'readActorScopedTerminalRouting')
          .mockRejectedValue(new Error('Completed replay invoked routing.'));
        jest
          .spyOn(scope.fundingAccounts, 'moveHeldToCaptured')
          .mockRejectedValue(new Error('Completed replay invoked the ledger.'));
        jest
          .spyOn(scope.outbox, 'insert')
          .mockRejectedValue(new Error('Completed replay invoked the outbox.'));
      },
    });
    const replayed = await postTerminal(app, order.actor, order.orderId, 'capture', key).expect(
      200,
    );
    expect(replayed.body).toEqual(first.body);
    expect(calls.historicalLocks).toHaveLength(0);
    expect(calls.bindingManagers).toHaveLength(0);
    expect(calls.learningManagers).toHaveLength(0);
    expect(calls.sealInputs).toHaveLength(0);
    expect(calls.grants).toHaveLength(0);
    expect(businessClock).toHaveBeenCalledTimes(clockCalls);
    expect(await observeCapture(database, order, observedRevisions)).toEqual(committed);
  });

  it.each(['not ready', 'bridge unavailable'] as const)(
    'rolls back the real CMB %s sentinel before invoking its owner mapper',
    async (failure) => {
      const target = await insertCaptureMediaCourse(
        database,
        failure === 'not ready' ? 'VIDEO' : 'TEXT',
      );
      const order = await reserveCapture(database, app, target);
      const before = await observeCapture(database, order);
      const bridge = jest.spyOn(TypeOrmMediaCatalogBindingFactory, 'createForLockedRevision');
      const trace = traceCapture({
        beforeSeal: async ({ manager, input }) => {
          if (
            failure === 'bridge unavailable' &&
            input.catalogSnapshotId === target.catalogSnapshotId
          ) {
            await manager.query("SET LOCAL lock_timeout = '400ms'");
          }
        },
      });
      const locker = database.source.createQueryRunner();
      try {
        if (failure === 'bridge unavailable') {
          await locker.startTransaction();
          // A real PostgreSQL lock failure inside the Media batch reaches the Catalog sentinel.
          await locker.query(
            `LOCK TABLE "${database.schemaName}".media_source_associations IN ACCESS EXCLUSIVE MODE`,
          );
        }
        expectOpaqueFailure(await postTerminal(app, order.actor, order.orderId, 'capture'));
      } finally {
        try {
          if (locker.isTransactionActive) await locker.rollbackTransaction();
        } finally {
          await locker.release();
        }
      }
      expect(trace.scopeCalls).toHaveBeenCalledTimes(1);
      expect(
        bridge.mock.calls.filter(([input]) => input.courseRevisionId === target.catalogSnapshotId),
      ).toHaveLength(1);
      const [rejected] = trace.rejected;
      expect(rejected).toBeInstanceOf(CatalogMediaBindingRollbackSentinel);
      expect(rejected).toMatchObject({
        attempt:
          failure === 'not ready'
            ? {
                kind: 'NOT_READY',
                code: 'MEDIA_CONTENT_NOT_READY',
                catalogSnapshotId: target.catalogSnapshotId,
              }
            : { kind: 'UNAVAILABLE', code: 'MEDIA_BRIDGE_UNAVAILABLE' },
      });
      expect(trace.mapped).toEqual([{ error: rejected, active: false }]);
      expect(trace.grants).toHaveLength(0);
      expect(await observeCapture(database, order)).toEqual(before);
    },
  );

  it.each(directCategories)(
    'preserves direct %s across rollback with neither mapper call nor retry',
    async (category) => {
      const target = await insertCaptureMediaCourse(database);
      const order = await reserveCapture(database, app, target);
      const before = await observeCapture(database, order);
      const direct = new CatalogMediaBindingUnavailableError(category);
      const trace = traceCapture({
        afterSeal: ({ input }) => {
          if (input.catalogSnapshotId === target.catalogSnapshotId) throw direct;
        },
      });
      expectOpaqueFailure(await postTerminal(app, order.actor, order.orderId, 'capture'));
      expect(trace.scopeCalls).toHaveBeenCalledTimes(1);
      expect(
        trace.seals.filter(({ input }) => input.catalogSnapshotId === target.catalogSnapshotId),
      ).toEqual([expect.objectContaining({ result: expect.objectContaining({ kind: 'SEALED' }) })]);
      expect(trace.rejected).toHaveLength(1);
      expect(trace.rejected[0]).toBe(direct);
      expect(direct.code).toBe(category);
      expect(trace.mapped).toEqual([]);
      expect(trace.grants).toHaveLength(0);
      expect(await observeCapture(database, order)).toEqual(before);
    },
  );

  it('bounds a real Catalog seal lock wait during normal capture and allows a later request', async () => {
    const target = await insertCaptureMediaCourse(database);
    const order = await reserveCapture(database, app, target);
    const before = await observeCapture(database, order);
    const key = randomUUID();
    const locker = database.source.createQueryRunner();
    const captureStarted = signal<number>();
    const trace = traceCapture({
      beforeSeal: async ({ manager }) => {
        captureStarted.resolve((await connectionOf(manager)).pid);
      },
    });
    let pending: Promise<Response> | undefined;
    let responseWhileLocked: Response | null = null;

    try {
      await locker.startTransaction();
      const holder = await connectionOf(locker.manager);
      await locker.query(
        `LOCK TABLE "${database.schemaName}".catalog_media_binding_seals IN ACCESS EXCLUSIVE MODE`,
      );
      pending = postTerminal(app, order.actor, order.orderId, 'capture', key).then(
        (response) => response,
      );
      await expectSealBlocking(database, await boundedSignal(captureStarted.promise), holder.pid);
      responseWhileLocked = await responseBeforeFixtureRelease(pending);
      expect(locker.isTransactionActive).toBe(true);
    } finally {
      try {
        if (locker.isTransactionActive) await locker.rollbackTransaction();
      } finally {
        try {
          await locker.release();
        } finally {
          if (pending !== undefined) await Promise.allSettled([pending]);
        }
      }
    }

    if (responseWhileLocked === null) {
      const afterRelease = await pending;
      throw new Error(
        `Normal capture did not return while PostgreSQL held the seal lock. HTTP after fixture released it: ${afterRelease?.status}.`,
      );
    }
    expectOpaqueFailure(responseWhileLocked);
    expect(trace.scopeCalls).toHaveBeenCalledTimes(1);
    expect(trace.sealInputs).toHaveLength(1);
    expect(trace.seals).toHaveLength(0);
    expect(trace.grants).toHaveLength(0);
    expect(trace.rejected).toHaveLength(1);
    expect(trace.rejected[0]).toBeInstanceOf(CatalogMediaBindingUnavailableError);
    expect(trace.rejected[0]).toMatchObject({ code: 'LOCK_FAILURE' });
    expect(trace.mapped).toEqual([]);
    expect(await observeCapture(database, order)).toEqual(before);

    await postTerminal(app, order.actor, order.orderId, 'capture', key).expect(200);
    expect(trace.scopeCalls).toHaveBeenCalledTimes(2);
    expect(trace.managers[1]).not.toBe(trace.managers[0]);
    expect(trace.rejected).toHaveLength(1);
    expect(trace.seals.map((seal) => seal.result.kind)).toEqual(['SEALED', 'SEALED']);
    const committed = await observeCapture(database, order);
    expect(committed).toMatchObject({
      order_row: { status: 'CAPTURED' },
      reservation: { state: 'CAPTURED' },
      funding: { held_minor_units: 0, captured_minor_units: 25 },
      outbox: [{ order_id: order.orderId, state: 'PENDING' }],
    });
    expect(committed.receipts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ operation: 'CAPTURE', idempotency_key: key, state: 'COMPLETED' }),
      ]),
    );
    expect(committed.seals).toHaveLength(2);
    expect(committed.enrollments).toHaveLength(2);
  });

  it.each(['seal', 'Learning grant', ...storageFaults] as const)(
    'rolls back the real seal and the entire transaction after successful %s',
    async (stage) => {
      const target = await insertCaptureMediaCourse(database);
      const order = await reserveCapture(database, app, target);
      const before = await observeCapture(database, order);
      const failure = new Error('Synthetic post-effect failure ' + stage);
      const fault = jest.fn((): never => {
        throw failure;
      });
      const trace = traceCapture({
        afterSeal: ({ input }) => {
          if (stage === 'seal' && input.catalogSnapshotId === target.catalogSnapshotId) fault();
        },
        afterGrant: () => {
          if (stage === 'Learning grant') fault();
        },
        afterScope: (scope) => {
          if (stage !== 'seal' && stage !== 'Learning grant') faultAfterEffect(scope, stage, fault);
        },
      });
      expectOpaqueFailure(await postTerminal(app, order.actor, order.orderId, 'capture'));
      expect(fault).toHaveBeenCalledTimes(1);
      expect(trace.scopeCalls).toHaveBeenCalledTimes(1);
      expect(trace.rejected[0]).toBe(failure);
      expect(trace.mapped).toEqual([]);
      expect(trace.seals).toContainEqual(
        expect.objectContaining({
          result: expect.objectContaining({
            catalogSnapshotId: target.catalogSnapshotId,
            kind: 'SEALED',
          }),
        }),
      );
      if (stage !== 'seal') {
        expect(trace.grants[0]?.result.outcome).toBe('CREATED');
      }
      expect(await observeCapture(database, order)).toEqual(before);
    },
  );

  it('rolls back the real seals on a fresh capture whose exact Learning acquisition was revoked', async () => {
    const target = await insertCaptureMediaCourse(database);
    const order = await reserveCapture(database, app, target);
    await seedRevokedEnrollment(database, order, now);
    const before = await observeCapture(database, order);
    expect(before.enrollments).toEqual([expect.objectContaining({ status: 'REVOKED' })]);
    const trace = traceCapture();
    expectOpaqueFailure(await postTerminal(app, order.actor, order.orderId, 'capture'));
    expect(trace.seals.map((row) => row.result.kind)).toEqual(['SEALED', 'SEALED']);
    expect(trace.grants.map((row) => row.result.outcome)).toEqual(['ALREADY_REVOKED']);
    expect(trace.rejected[0]).toMatchObject({ name: 'CommerceFreshCaptureRevokedInvariantError' });
    expect(trace.mapped).toEqual([]);
    expect(await observeCapture(database, order)).toEqual(before);
  });

  it.each(['waiter succeeds', 'waiter fails and a later request succeeds'] as const)(
    'observes the committed same-course seal across real READ COMMITTED contention when the %s',
    async (scenario) => {
      const target = await insertCaptureMediaCourse(database);
      const winner = await reserveCapture(database, app, target);
      const waiter = await reserveCapture(database, app, target);
      const waiterBefore = await observeCapture(database, waiter);
      const lockFailure = new CatalogMediaBindingUnavailableError('LOCK_FAILURE');
      const winnerSealed = signal<number>();
      const waiterStarted = signal<number>();
      const resumeWinner = signal<void>();
      const trace = traceCapture({
        beforeHistoricalLock: async (manager) => {
          if (trace.managers[1] === manager)
            waiterStarted.resolve((await connectionOf(manager)).pid);
        },
        afterSeal: async ({ manager, input, result }) => {
          if (input.catalogSnapshotId !== target.catalogSnapshotId) return;
          if (trace.managers[0] === manager) {
            expect(result.kind).toBe('SEALED');
            winnerSealed.resolve((await connectionOf(manager)).pid);
            await resumeWinner.promise;
          }
          if (trace.managers[1] === manager && scenario !== 'waiter succeeds') throw lockFailure;
        },
      });
      const initiate = (order: CaptureOrder, key: string) =>
        postTerminal(app, order.actor, order.orderId, 'capture', key).then((response) => response);
      const winning = initiate(winner, randomUUID());
      const waiterKey = randomUUID();
      let waiting: typeof winning | undefined;
      try {
        const winnerPid = await boundedSignal(winnerSealed.promise);
        waiting = initiate(waiter, waiterKey);
        const waiterPid = await boundedSignal(waiterStarted.promise);
        await expectCourseBlocking(database, waiterPid, winnerPid);
        expect(trace.sealInputs.some((row) => row.manager === trace.managers[1])).toBe(false);
        expect(await observeCapture(database, waiter)).toEqual(waiterBefore);
      } finally {
        resumeWinner.resolve();
        await Promise.allSettled([winning, ...(waiting === undefined ? [] : [waiting])]);
      }
      expect((await winning).status).toBe(200);
      const waitingResponse = await waiting;
      if (waitingResponse === undefined) throw new Error('Waiter was not admitted.');
      expect(trace.scopeCalls).toHaveBeenCalledTimes(2);
      expect(sharedSealKinds(trace.seals, target.catalogSnapshotId)).toEqual([
        'SEALED',
        'ALREADY_SEALED',
      ]);
      if (scenario === 'waiter succeeds') {
        expect(waitingResponse.status).toBe(200);
        expect(trace.rejected).toEqual([]);
      } else {
        expectOpaqueFailure(waitingResponse);
        expect(trace.rejected).toHaveLength(1);
        expect(trace.rejected[0]).toBe(lockFailure);
        expect(trace.mapped).toEqual([]);
        const durable = await observeCapture(database, waiter);
        expect(durable).toEqual({
          ...waiterBefore,
          bindings: [expect.objectContaining({ catalog_snapshot_id: target.catalogSnapshotId })],
          seals: [expect.objectContaining({ catalog_snapshot_id: target.catalogSnapshotId })],
        });
        await postTerminal(app, waiter.actor, waiter.orderId, 'capture', waiterKey).expect(200);
        expect(trace.scopeCalls).toHaveBeenCalledTimes(3);
        expect(trace.managers[2]).not.toBe(trace.managers[1]);
        expect(sharedSealKinds(trace.seals, target.catalogSnapshotId)).toEqual([
          'SEALED',
          'ALREADY_SEALED',
          'ALREADY_SEALED',
        ]);
      }
      for (const order of [winner, waiter]) {
        const durable = await observeCapture(database, order);
        expect(durable).toMatchObject({
          order_row: { status: 'CAPTURED' },
          attempt: { state: 'CAPTURED' },
          reservation: { state: 'CAPTURED' },
          funding: { held_minor_units: 0, captured_minor_units: 25 },
          outbox: [{ order_id: order.orderId, state: 'PENDING' }],
          bindings: [{ catalog_snapshot_id: target.catalogSnapshotId }],
        });
        expect(durable.seals).toHaveLength(2);
        expect(durable.enrollments).toHaveLength(2);
      }
    },
  );
});

interface Signal<Value> {
  readonly promise: Promise<Value>;
  readonly resolve: (value: Value) => void;
}
function signal<Value>(): Signal<Value> {
  let resolve: (value: Value) => void = () => {
    throw new Error('Missing signal resolver.');
  };
  const promise = new Promise<Value>((publish) => {
    resolve = publish;
  });
  return { promise, resolve };
}

async function boundedSignal<Value>(promise: Promise<Value>): Promise<Value> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('Capture did not reach the expected synchronization point.')),
      8_000,
    );
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function responseBeforeFixtureRelease(pending: Promise<Response>): Promise<Response | null> {
  let timer: NodeJS.Timeout | undefined;
  // Give the application deadline headroom. This timer only releases the fixture on a regression.
  const watchdog = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), 8_000);
  });
  try {
    return await Promise.race([pending, watchdog]);
  } finally {
    clearTimeout(timer);
  }
}

interface SealKindObservation {
  readonly manager: EntityManager;
  readonly input: { readonly catalogSnapshotId: string };
  readonly result: { readonly kind: string };
}
function sharedSealKinds(
  seals: readonly SealKindObservation[],
  catalogSnapshotId: string,
): string[] {
  return seals
    .filter((call) => call.input.catalogSnapshotId === catalogSnapshotId)
    .map((call) => call.result.kind);
}
