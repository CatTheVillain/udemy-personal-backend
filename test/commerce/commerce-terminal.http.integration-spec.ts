import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import type { INestApplication } from '@nestjs/common';
import request, { type Response } from 'supertest';

import type {
  CatalogHistoricalOrderSnapshotsLocked,
  LockCatalogCommerceHistoricalOrderSnapshotsInput,
} from '../../src/modules/catalog/application/contracts/catalog-commerce-snapshot.contracts';
import type {
  CatalogMediaBindingCaptureAttempt,
  SealCatalogSnapshotForAcquisitionInput,
} from '../../src/modules/catalog/application/contracts/catalog-media-binding.contracts';
import { CatalogMediaBindingSealApplicationService } from '../../src/modules/catalog/application/services/catalog-media-binding-seal.service';
import { TypeOrmCatalogCommerceHistoricalOrderSnapshotsPort } from '../../src/modules/catalog/infrastructure/persistence/ports/typeorm-catalog-commerce-historical-order-snapshots.port';
import type { ReconcileExpiredReservationsResult } from '../../src/modules/commerce/application/contracts/reconcile-expired-reservations.contracts';
import type {
  RepoTransitionOrderInput,
  RepoTransitionOrderResult,
} from '../../src/modules/commerce/application/contracts/order.contracts';
import { ReconcileExpiredReservationsUseCase } from '../../src/modules/commerce/application/services/reconcile-expired-reservations';
import { CommerceBackgroundWorker } from '../../src/modules/commerce/infrastructure/jobs/commerce-background-worker';
import { TypeOrmCommerceOutboxEventRepository } from '../../src/modules/commerce/infrastructure/persistence/repositories/typeorm-commerce-outbox-event.repository';
import { TypeOrmFundingAccountRepository } from '../../src/modules/commerce/infrastructure/persistence/repositories/typeorm-funding-account.repository';
import { TypeOrmOrderRepository } from '../../src/modules/commerce/infrastructure/persistence/repositories/typeorm-order.repository';
import type {
  GrantCapturedAcquisitionInput,
  GrantCapturedAcquisitionResult,
} from '../../src/modules/learning/application/contracts/captured-acquisition.contracts';
import {
  REVOKE_ACQUISITION_ACCESS_PORT,
  type RevokeAcquisitionAccessPort,
} from '../../src/modules/learning/application/contracts/revoke-acquisition.contracts';
import { GrantCapturedAcquisition } from '../../src/modules/learning/application/services/grant-captured-acquisition';
import {
  addCourse,
  type ActorSession,
  origin,
  postTerminal,
  reserveCurrentCart,
  signIn,
  TerminalDatabase,
  type WorkflowGraph,
} from './commerce-terminal.fixture';

const initialInstant = Date.parse('2030-02-03T04:05:06.789Z');
const dayMs = 24 * 60 * 60 * 1000;
const orderPrice = 25;
const funding = 100;

interface ReservedOrder {
  readonly actor: ActorSession;
  readonly orderId: string;
  readonly reservationId: string;
  readonly expiresAt: string;
  readonly courseId: string;
  readonly courseRevisionId: string;
  readonly reserveKey: string;
  readonly reserveResponse: Response;
  readonly before: WorkflowGraph;
}

interface AcquisitionTraces {
  seal: jest.SpyInstance<
    Promise<CatalogMediaBindingCaptureAttempt>,
    [SealCatalogSnapshotForAcquisitionInput]
  >;
  grant: jest.SpyInstance<Promise<GrantCapturedAcquisitionResult>, [GrantCapturedAcquisitionInput]>;
}

type HistoricalTrace = jest.SpyInstance<
  Promise<CatalogHistoricalOrderSnapshotsLocked>,
  [LockCatalogCommerceHistoricalOrderSnapshotsInput]
>;

interface TerminalResponse {
  readonly data: Record<string, string | number | null>;
}

describe('Commerce terminal settlement', () => {
  let app: INestApplication;
  let database: TerminalDatabase;
  let caseNumber = 0;
  let caseInstant: string;
  const now = jest.fn(() => caseInstant);

  beforeAll(async () => {
    database = await TerminalDatabase.start();
  });

  beforeEach(async () => {
    // Earlier cases remain in this database at later dates, outside this case's expiry window.
    caseInstant = new Date(initialInstant - caseNumber * dayMs).toISOString();
    caseNumber += 1;
    now.mockReset().mockImplementation(() => caseInstant);
    app = await database.startApplication(now);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await app?.close();
  });

  afterAll(async () => {
    await database?.stop();
  });

  it('releases a real reserved order through the authenticated owner route and freezes its replay', async () => {
    const order = await reserveOrder();
    const reserveReceipt = (await database.receipts(order.actor.id))[0];
    const key = randomUUID();
    const { seal, grant } = traceAcquisition();
    const released = await postTerminal(app, order.actor, order.orderId, 'release', key);
    expect(released.body).toEqual(terminalBody(order, 'RELEASED', caseInstant));
    expect(released.status).toBe(200);
    const after = await database.graph(order.orderId);
    expectMovement(after, order.before, 'RELEASED', caseInstant);
    expect(after.enrollments).toEqual([]);
    expect(after.outbox).toEqual([]);

    const receipts = await database.receipts(order.actor.id);
    expect(receipts).toEqual(expect.arrayContaining([reserveReceipt]));
    expect(receipts).toHaveLength(2);
    expect(receipts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ operation: 'RELEASE', state: 'COMPLETED' }),
      ]),
    );
    now.mockClear().mockImplementation(unexpectedClock);
    const historical = traceHistorical();
    const replay = await postTerminal(app, order.actor, order.orderId, 'release', key).expect(200);
    expect(replay.body).toEqual(released.body);
    expect(historical).not.toHaveBeenCalled();
    expect(now).not.toHaveBeenCalled();
    expect(seal).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();
    expect(await database.graph(order.orderId)).toEqual(after);
    expect(await database.receipts(order.actor.id)).toEqual(receipts);
  });

  it('uses session ownership, validates the closed terminal ingress and fences actor-scoped idempotency', async () => {
    const order = await reserveOrder();
    const outsider = await signIn(app);
    const key = randomUUID();
    const route = `/api/v1/orders/${order.orderId}/release`;
    const { seal, grant } = traceAcquisition();
    const historical = traceHistorical();
    const routing = jest.spyOn(TypeOrmOrderRepository.prototype, 'readActorScopedTerminalRouting');
    now.mockClear();

    const unsigned = await request(app.getHttpServer()).post(route).set('Origin', origin).send({});
    expectProblem(unsigned, 401, 'AUTHENTICATION_REQUIRED');
    const invalidOrigin = await postTerminal(app, order.actor, order.orderId, 'release').set(
      'Origin',
      'https://untrusted.example.test',
    );
    expectProblem(invalidOrigin, 403, 'CSRF_INVALID');
    await postTerminal(app, order.actor, order.orderId, 'release')
      .send({ actorId: outsider.id })
      .expect(400);
    await postTerminal(app, order.actor, 'bad-id', 'capture').expect(400);
    await postTerminal(app, order.actor, order.orderId, 'capture')
      .unset('Idempotency-Key')
      .expect(400);
    expect(routing).not.toHaveBeenCalled();
    expect(await database.receipts(order.actor.id)).toHaveLength(1);

    const foreign = await postTerminal(app, outsider, order.orderId, 'release', key);
    expectProblem(foreign, 404, 'order_not_found');
    const afterDenied = await database.receipts(outsider.id);
    expect(afterDenied).toHaveLength(1);
    const missing = await postTerminal(app, outsider, randomUUID(), 'release');
    expectProblem(missing, 404, 'order_not_found');
    expect({ ...foreign.body, requestId: missing.body.requestId }).toEqual(missing.body);
    routing.mockClear();
    const foreignReplay = await postTerminal(app, outsider, order.orderId, 'release', key);
    expectProblem(foreignReplay, 404, 'order_not_found');
    expect(routing).not.toHaveBeenCalled();
    expect(now).not.toHaveBeenCalled();
    expect(historical).not.toHaveBeenCalled();
    expect(await database.graph(order.orderId)).toEqual(order.before);

    await postTerminal(app, order.actor, order.orderId, 'release', key).expect(200);
    const ownerReceipts = await database.receipts(order.actor.id);
    const released = await database.graph(order.orderId);
    now.mockClear().mockImplementation(unexpectedClock);
    historical.mockClear();
    routing.mockClear();
    const differentOperation = await postTerminal(app, order.actor, order.orderId, 'capture', key);
    expectProblem(differentOperation, 409, 'idempotency_key_conflict');
    const differentOrder = await postTerminal(app, order.actor, randomUUID(), 'release', key);
    expectProblem(differentOrder, 409, 'idempotency_key_conflict');
    expect(routing).not.toHaveBeenCalled();
    expect(historical).not.toHaveBeenCalled();
    expect(now).not.toHaveBeenCalled();
    expect(seal).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();
    expect(await database.receipts(order.actor.id)).toEqual(ownerReceipts);
    expect(await database.graph(order.orderId)).toEqual(released);
  });

  it('captures the immutable snapshot and replays after actual Learning revocation without any new effects', async () => {
    const order = await reserveOrder();
    await database.currentCart.changeCatalogPointer(order.courseId);
    const key = randomUUID();
    const { seal, grant } = traceAcquisition();
    const historical = traceHistorical();
    const routing = jest.spyOn(TypeOrmOrderRepository.prototype, 'readActorScopedTerminalRouting');
    const movement = jest.spyOn(TypeOrmFundingAccountRepository.prototype, 'moveHeldToCaptured');
    const outbox = jest.spyOn(TypeOrmCommerceOutboxEventRepository.prototype, 'insert');

    const response = await postTerminal(app, order.actor, order.orderId, 'capture', key).expect(
      200,
    );
    expect(response.body).toEqual(terminalBody(order, 'CAPTURED', caseInstant));
    expect(seal.mock.calls).toEqual([[{ catalogSnapshotId: order.courseRevisionId }]]);
    expect(grant).toHaveBeenCalledTimes(1);
    const [historicalCall] = historical.mock.invocationCallOrder;
    const [sealCall] = seal.mock.invocationCallOrder;
    const [grantCall] = grant.mock.invocationCallOrder;
    if (historicalCall === undefined || sealCall === undefined || grantCall === undefined) {
      throw new Error('Expected the historical lock, exact seal and Learning grant to execute.');
    }
    expect(historicalCall).toBeLessThan(sealCall);
    expect(sealCall).toBeLessThan(grantCall);
    const acquired = await database.graph(order.orderId);
    expectMovement(acquired, order.before, 'CAPTURED', caseInstant);
    expectCaptureEvidence(acquired, order, caseInstant);

    const acquisitionId = grant.mock.calls[0]?.[0].acquisitionId;
    expect(acquisitionId).toEqual(expect.any(String));
    const revoke = app.get<RevokeAcquisitionAccessPort>(REVOKE_ACQUISITION_ACCESS_PORT);
    await expect(
      revoke.revokeAcquisitionAccess({
        acquisitionId,
        revokedAt: order.expiresAt,
        sourceOrderId: order.orderId,
        sourceEventId: randomUUID(),
      }),
    ).resolves.toMatchObject({ outcome: 'REVOKED' });
    const revoked = await database.graph(order.orderId);
    expect(revoked.enrollments).toEqual([
      expect.objectContaining({ acquisition_id: acquisitionId, status: 'REVOKED' }),
    ]);
    const receipts = await database.receipts(order.actor.id);
    for (const spy of [seal, grant, historical, routing, movement, outbox]) spy.mockClear();
    now.mockClear().mockImplementation(unexpectedClock);

    const replay = await postTerminal(app, order.actor, order.orderId, 'capture', key).expect(200);
    expect(replay.body).toEqual(response.body);
    for (const spy of [seal, grant, historical, routing, movement, outbox, now]) {
      expect(spy).not.toHaveBeenCalled();
    }
    expect(await database.graph(order.orderId)).toEqual(revoked);
    expect(await database.receipts(order.actor.id)).toEqual(receipts);
  });

  it('rechecks capture expiry after the funding row lock and releases the persisted hold once on reconciliation', async () => {
    const order = await reserveOrder();
    const initialReceipts = await database.receipts(order.actor.id);
    const { seal, grant } = traceAcquisition();
    const captureKey = randomUUID();
    let capture: Promise<Response> | undefined;
    now.mockClear();
    try {
      await database.withBlocker(
        'commerce_funding_accounts',
        order.before.account_id,
        async (holder, pid) => {
          capture = postTerminal(app, order.actor, order.orderId, 'capture', captureKey).then(
            (response) => response,
          );
          void Promise.allSettled([capture]);
          await database.awaitWaiter([pid], 'commerce_funding_accounts');
          expect(now).not.toHaveBeenCalled();
          expect(await database.graph(order.orderId)).toEqual(order.before);
          now.mockReturnValue(order.expiresAt);
          await holder.commitTransaction();
        },
      );
    } finally {
      await Promise.allSettled([capture]);
    }
    expect(capture).toBeDefined();
    const expiredCapture = await capture;
    expectProblem(expiredCapture, 409, 'reservation_expired');
    expect(await database.graph(order.orderId)).toEqual(order.before);
    const expiredReceipts = await database.receipts(order.actor.id);
    expect(expiredReceipts).toHaveLength(2);
    expect(expiredReceipts).toEqual(expect.arrayContaining(initialReceipts));

    await expect(reconcile(order.expiresAt)).resolves.toEqual(summary(1, 1, 0));
    const expired = await database.graph(order.orderId);
    expectMovement(expired, order.before, 'EXPIRED', order.expiresAt);
    expect(expired.enrollments).toEqual([]);
    expect(expired.outbox).toEqual([]);
    const later = offsetInstant(order.expiresAt, dayMs / 2);
    now.mockReturnValue(later);
    await expect(reconcile(later)).resolves.toEqual(summary(0, 0, 0));
    expectProblem(
      await postTerminal(app, order.actor, order.orderId, 'release'),
      409,
      'reservation_already_terminal',
    );
    expectProblem(
      await postTerminal(app, order.actor, order.orderId, 'capture'),
      409,
      'reservation_already_terminal',
    );
    const historical = traceHistorical();
    now.mockClear().mockImplementation(unexpectedClock);
    expectProblem(
      await postTerminal(app, order.actor, order.orderId, 'capture', captureKey),
      409,
      'reservation_expired',
    );
    const reserveReplay = await reserveCurrentCart(app, order.actor, order.reserveKey).expect(201);
    expect(reserveReplay.body).toEqual(order.reserveResponse.body);
    expect(now).not.toHaveBeenCalled();
    expect(historical).not.toHaveBeenCalled();
    expect(seal).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();
    expect(await database.graph(order.orderId)).toEqual(expired);
    expect(await database.receipts(order.actor.id)).toEqual(
      expect.arrayContaining(expiredReceipts),
    );
  });

  it('uses the original reserve receipt ahead of Catalog locks and respects selection versus the authoritative clock', async () => {
    const due = await reserveOrder();
    now.mockReturnValue(offsetInstant(caseInstant, 5 * 60 * 1000));
    const future = await reserveOrder();
    const initialReceipts = await database.receipts(due.actor.id);
    const { seal, grant } = traceAcquisition();
    await expect(reconcile(offsetInstant(due.expiresAt, -1))).resolves.toEqual(summary(0, 0, 0));
    now.mockClear().mockReturnValue(offsetInstant(due.expiresAt, -1));
    const historical = traceHistorical();
    let skipped: Promise<ReconcileExpiredReservationsResult> | undefined;
    try {
      await database.withBlocker(
        'commerce_receipts',
        due.before.origin_receipt_id,
        async (holder, pid) => {
          skipped = reconcile(due.expiresAt);
          void Promise.allSettled([skipped]);
          await database.awaitWaiter([pid], 'commerce_receipts');
          expect(now).not.toHaveBeenCalled();
          expect(historical).not.toHaveBeenCalled();
          await database.withFreshObserver(async (observer) => {
            await expect(
              observer.query(
                `SELECT id FROM "${database.schemaName}".catalog_courses WHERE id = $1 FOR UPDATE NOWAIT`,
                [due.courseId],
              ),
            ).resolves.toEqual([{ id: due.courseId }]);
          });
          await holder.commitTransaction();
        },
      );
    } finally {
      await Promise.allSettled([skipped]);
    }
    await expect(skipped).resolves.toEqual(summary(1, 0, 1));
    expect(now).toHaveBeenCalledTimes(1);
    expect(historical).toHaveBeenCalledTimes(1);
    expect(await database.graph(due.orderId)).toEqual(due.before);
    expect(await database.graph(future.orderId)).toEqual(future.before);

    now.mockReturnValue(due.expiresAt);
    await expect(reconcile(due.expiresAt)).resolves.toEqual(summary(1, 1, 0));
    const expired = await database.graph(due.orderId);
    expectMovement(expired, due.before, 'EXPIRED', due.expiresAt);
    expect(expired.enrollments).toEqual([]);
    expect(expired.outbox).toEqual([]);
    expect(await database.graph(future.orderId)).toEqual(future.before);
    expect(await database.receipts(due.actor.id)).toEqual(initialReceipts);
    expect(seal).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();
  });

  it('lets an owner release a due RESERVED order and replays after the client discards the first response', async () => {
    const order = await reserveOrder();
    const key = randomUUID();
    const { seal, grant } = traceAcquisition();
    now.mockReturnValue(order.expiresAt);
    const response = await fetch(`${await app.getUrl()}/api/v1/orders/${order.orderId}/release`, {
      method: 'POST',
      headers: {
        Cookie: order.actor.cookie,
        Origin: origin,
        'X-CSRF-Token': order.actor.csrfToken,
        'Idempotency-Key': key,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    await response.body?.cancel();
    expect(response.status).toBe(200);
    const released = await database.graph(order.orderId);
    expectMovement(released, order.before, 'RELEASED', order.expiresAt);
    const receipts = await database.receipts(order.actor.id);
    await expect(reconcile(order.expiresAt)).resolves.toEqual(summary(0, 0, 0));
    now.mockClear().mockImplementation(unexpectedClock);
    const replay = await postTerminal(app, order.actor, order.orderId, 'release', key).expect(200);
    expect(replay.body).toEqual(terminalBody(order, 'RELEASED', order.expiresAt));
    expect(now).not.toHaveBeenCalled();
    expect(seal).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();
    expect(await database.graph(order.orderId)).toEqual(released);
    expect(await database.receipts(order.actor.id)).toEqual(receipts);
  });

  it('returns the PR #35 expired hold once through the registered worker and makes the full balance reservable again', async () => {
    const order = await reserveOrder();
    const receipts = await database.receipts(order.actor.id);
    const { seal, grant } = traceAcquisition();
    const worker = app.get(CommerceBackgroundWorker);
    const pages = jest.spyOn(app.get(ReconcileExpiredReservationsUseCase), 'reconcilePage');
    now.mockReturnValue(order.expiresAt);
    worker.start();

    const deadline = Date.now() + 7000;
    while (pages.mock.results.length < 2 && Date.now() < deadline) await delay(25);
    const [first, second] = pages.mock.results;
    expect(first?.type).toBe('return');
    expect(second?.type).toBe('return');
    await expect(first?.value).resolves.toMatchObject({ result: summary(1, 1, 0) });
    await expect(second?.value).resolves.toMatchObject({ result: summary(0, 0, 0) });
    await worker.onModuleDestroy();

    const expired = await database.graph(order.orderId);
    expectMovement(expired, order.before, 'EXPIRED', order.expiresAt);
    expect(expired.enrollments).toEqual([]);
    expect(expired.outbox).toEqual([]);
    expect(await database.receipts(order.actor.id)).toEqual(receipts);
    expect(seal).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();

    const fullPrice = await database.currentCart.publish(funding);
    await addCourse(app, order.actor, fullPrice.courseId).expect(201);
    const response = await reserveCurrentCart(app, order.actor).expect(201);
    expect(response.body.data).toMatchObject({ status: 'RESERVED', totalMinorUnits: funding });
  });

  it('dispatches a committed notification independently of a blocked expiry and later releases that hold once', async () => {
    const due = await reserveOrder();
    const captured = await reserveOrder();
    await postTerminal(app, captured.actor, captured.orderId, 'capture').expect(200);
    const pending = await database.graph(captured.orderId);
    expect(pending.outbox).toEqual([expect.objectContaining({ state: 'PENDING' })]);
    expect(pending.deliveries).toBe(0);
    const receipts = await database.receipts(due.actor.id);
    const { seal, grant } = traceAcquisition();
    const worker = app.get(CommerceBackgroundWorker);
    const pages = jest.spyOn(app.get(ReconcileExpiredReservationsUseCase), 'reconcilePage');
    now.mockReturnValue(due.expiresAt);

    try {
      await database.withBlocker(
        'commerce_funding_accounts',
        due.before.account_id,
        async (holder, pid) => {
          worker.start();
          await database.awaitWaiter([pid], 'commerce_funding_accounts');
          await expect(
            pollUntil(async () => {
              const current = await database.graph(captured.orderId);
              return current.outbox[0]?.state === 'DELIVERED' && current.deliveries === 1;
            }),
          ).resolves.toBe(true);
          expect(holder.isTransactionActive).toBe(true);

          const first = pages.mock.results[0];
          if (first?.type !== 'return') throw new Error('Expected the first real expiry attempt.');
          let finished = false;
          void Promise.allSettled([first.value]).then(() => {
            finished = true;
          });
          await expect(pollUntil(() => Promise.resolve(finished))).resolves.toBe(true);
          await expect(first.value).resolves.toMatchObject({
            result: { ...summary(1, 0, 0), failures: 1 },
          });
          expect(await database.graph(due.orderId)).toEqual(due.before);
          expect(await database.receipts(due.actor.id)).toEqual(receipts);
          await holder.commitTransaction();
        },
      );

      await expect(
        pollUntil(async () => (await database.graph(due.orderId)).reservation_state === 'EXPIRED'),
      ).resolves.toBe(true);
      const expired = await database.graph(due.orderId);
      expectMovement(expired, due.before, 'EXPIRED', due.expiresAt);
      expect(expired.enrollments).toEqual([]);
      expect(expired.outbox).toEqual([]);
      await expect(reconcile(due.expiresAt)).resolves.toEqual(summary(0, 0, 0));
      expect(await database.graph(due.orderId)).toEqual(expired);
      expect(await database.receipts(due.actor.id)).toEqual(receipts);
      const delivered = await database.graph(captured.orderId);
      expect(delivered.deliveries).toBe(1);
      expect(delivered.outbox).toEqual([
        expect.objectContaining({ id: pending.outbox[0]?.id, state: 'DELIVERED' }),
      ]);
      expect({ ...delivered, deliveries: 0, outbox: pending.outbox }).toEqual(pending);
      expect(seal).not.toHaveBeenCalled();
      expect(grant).not.toHaveBeenCalled();
    } finally {
      await worker.onModuleDestroy();
    }
  });

  it.each(['release', 'expiry'] as const)(
    'rolls back funding, terminal rows and receipt creation when %s fails after the real order update',
    async (operation) => {
      const order = await reserveOrder();
      const receipts = await database.receipts(order.actor.id);
      const { seal, grant } = traceAcquisition();
      const key = randomUUID();
      const marker = randomUUID();
      const update = TypeOrmOrderRepository.prototype.transition;
      const failure = jest.spyOn(TypeOrmOrderRepository.prototype, 'transition');
      let faultReached = false;
      failure.mockImplementationOnce(async function (
        this: TypeOrmOrderRepository,
        input: RepoTransitionOrderInput,
      ): Promise<RepoTransitionOrderResult> {
        expect(await update.call(this, input)).toMatchObject({ kind: 'TRANSITIONED' });
        expect(await database.graph(order.orderId)).toEqual(order.before);
        faultReached = true;
        throw new Error(marker);
      });

      if (operation === 'release') {
        const response = await postTerminal(app, order.actor, order.orderId, 'release', key);
        expectProblem(response, 500, 'INTERNAL_ERROR');
        expect(response.text).not.toContain(marker);
      } else {
        now.mockReturnValue(order.expiresAt);
        await expect(reconcile(order.expiresAt)).resolves.toEqual({
          ...summary(1, 0, 0),
          failures: 1,
        });
      }
      expect(failure).toHaveBeenCalledTimes(1);
      expect(faultReached).toBe(true);
      expect(await database.graph(order.orderId)).toEqual(order.before);
      expect(await database.receipts(order.actor.id)).toEqual(receipts);
      failure.mockRestore();

      if (operation === 'release') {
        await postTerminal(app, order.actor, order.orderId, 'release', key).expect(200);
        expectMovement(await database.graph(order.orderId), order.before, 'RELEASED', caseInstant);
      } else {
        await expect(reconcile(order.expiresAt)).resolves.toEqual(summary(1, 1, 0));
        expectMovement(
          await database.graph(order.orderId),
          order.before,
          'EXPIRED',
          order.expiresAt,
        );
      }
      expect(seal).not.toHaveBeenCalled();
      expect(grant).not.toHaveBeenCalled();
    },
  );

  it.each(['capture', 'release'] as const)(
    'serializes capture versus release with %s ahead on the original receipt',
    async (firstOperation) => {
      const order = await reserveOrder();
      const secondOperation = firstOperation === 'capture' ? 'release' : 'capture';
      const { seal, grant } = traceAcquisition();
      const firstKey = randomUUID();
      const secondKey = randomUUID();
      const [winner, loser] = await raceOnOriginalReceipt(
        order,
        () =>
          postTerminal(app, order.actor, order.orderId, firstOperation, firstKey).then(
            (response) => response,
          ),
        () =>
          postTerminal(app, order.actor, order.orderId, secondOperation, secondKey).then(
            (response) => response,
          ),
      );
      const status = firstOperation === 'capture' ? 'CAPTURED' : 'RELEASED';
      expect(winner.status).toBe(200);
      expect(winner.body).toEqual(terminalBody(order, status, caseInstant));
      expectProblem(loser, 409, 'reservation_already_terminal');
      const committed = await database.graph(order.orderId);
      expectMovement(committed, order.before, status, caseInstant);
      if (status === 'CAPTURED') {
        expectCaptureEvidence(committed, order, caseInstant);
        expect(seal).toHaveBeenCalledTimes(1);
        expect(grant).toHaveBeenCalledTimes(1);
      } else {
        expect(committed.enrollments).toEqual([]);
        expect(committed.outbox).toEqual([]);
        expect(seal).not.toHaveBeenCalled();
        expect(grant).not.toHaveBeenCalled();
      }
      const receipts = await database.receipts(order.actor.id);
      expect(receipts).toHaveLength(3);
      now.mockClear().mockImplementation(unexpectedClock);
      expect(
        (await postTerminal(app, order.actor, order.orderId, firstOperation, firstKey)).body,
      ).toEqual(winner.body);
      expectProblem(
        await postTerminal(app, order.actor, order.orderId, secondOperation, secondKey),
        409,
        'reservation_already_terminal',
      );
      expect(now).not.toHaveBeenCalled();
      expect(await database.graph(order.orderId)).toEqual(committed);
      expect(await database.receipts(order.actor.id)).toEqual(receipts);
    },
  );

  it('lets an admitted capture beat an expiry candidate waiting on a separate connection', async () => {
    const order = await reserveOrder();
    const { seal, grant } = traceAcquisition();
    const [capture, expired] = await raceOnOriginalReceipt(
      order,
      () => postTerminal(app, order.actor, order.orderId, 'capture').then((response) => response),
      () => reconcile(order.expiresAt),
    );
    expect(capture.status).toBe(200);
    expect(capture.body).toEqual(terminalBody(order, 'CAPTURED', caseInstant));
    expect(expired).toEqual(summary(1, 0, 1));
    const captured = await database.graph(order.orderId);
    expectMovement(captured, order.before, 'CAPTURED', caseInstant);
    expectCaptureEvidence(captured, order, caseInstant);
    expect(seal).toHaveBeenCalledTimes(1);
    expect(grant).toHaveBeenCalledTimes(1);
    expect(await database.receipts(order.actor.id)).toHaveLength(2);
  });

  it('lets a selected expiry beat capture and returns the held funds exactly once', async () => {
    const order = await reserveOrder();
    now.mockReturnValue(order.expiresAt);
    const { seal, grant } = traceAcquisition();
    const [expired, capture] = await raceOnOriginalReceipt(
      order,
      () => reconcile(order.expiresAt),
      () => postTerminal(app, order.actor, order.orderId, 'capture').then((response) => response),
    );
    expect(expired).toEqual(summary(1, 1, 0));
    expectProblem(capture, 409, 'reservation_already_terminal');
    const committed = await database.graph(order.orderId);
    expectMovement(committed, order.before, 'EXPIRED', order.expiresAt);
    expect(committed.enrollments).toEqual([]);
    expect(committed.outbox).toEqual([]);
    await expect(reconcile(order.expiresAt)).resolves.toEqual(summary(0, 0, 0));
    expect(seal).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();
    expect(await database.graph(order.orderId)).toEqual(committed);
    expect(await database.receipts(order.actor.id)).toHaveLength(2);
  });

  async function reserveOrder(): Promise<ReservedOrder> {
    const actor = await signIn(app);
    const course = await database.currentCart.publish(orderPrice);
    await database.currentCart.fund(actor.id, funding);
    await addCourse(app, actor, course.courseId).expect(201);
    const reserveKey = randomUUID();
    const reserveResponse = await reserveCurrentCart(app, actor, reserveKey).expect(201);
    const orderId: unknown = reserveResponse.body?.data?.orderId;
    const reservationId: unknown = reserveResponse.body?.data?.reservationId;
    const expiresAt: unknown = reserveResponse.body?.data?.expiresAt;
    if (
      typeof orderId !== 'string' ||
      typeof reservationId !== 'string' ||
      typeof expiresAt !== 'string'
    ) {
      throw new Error('Expected persisted reservation identity and expiry.');
    }
    const before = await database.graph(orderId);
    expect(before).toMatchObject({
      order_status: 'RESERVED',
      attempt_state: 'RESERVED',
      reservation_state: 'RESERVED',
      available: funding - orderPrice,
      held: orderPrice,
      captured: 0,
      enrollments: [],
      outbox: [],
    });
    return {
      actor,
      orderId,
      reservationId,
      expiresAt,
      reserveKey,
      reserveResponse,
      before,
      ...course,
    };
  }

  function reconcile(selectionNow: string): Promise<ReconcileExpiredReservationsResult> {
    return app.get(ReconcileExpiredReservationsUseCase).execute({ selectionNow, limit: 10 });
  }

  async function raceOnOriginalReceipt<First, Second>(
    order: ReservedOrder,
    first: () => Promise<First>,
    second: () => Promise<Second>,
  ): Promise<[First, Second]> {
    const pending: Promise<unknown>[] = [];
    try {
      const [firstResult, secondResult] = await database.withBlocker(
        'commerce_receipts',
        order.before.origin_receipt_id,
        async (holder, holderPid) => {
          const firstResult = first();
          pending.push(firstResult);
          void Promise.allSettled([firstResult]);
          const firstPid = await database.awaitWaiter([holderPid], 'commerce_receipts');
          const secondResult = second();
          pending.push(secondResult);
          void Promise.allSettled([secondResult]);
          const secondPid = await database.awaitWaiter([holderPid, firstPid], 'commerce_receipts');
          expect(new Set([holderPid, firstPid, secondPid]).size).toBe(3);
          expect(await database.graph(order.orderId)).toEqual(order.before);
          await holder.commitTransaction();
          return [firstResult, secondResult] as const;
        },
      );
      return await Promise.all([firstResult, secondResult]);
    } finally {
      await Promise.allSettled(pending);
    }
  }
});

function traceAcquisition(): AcquisitionTraces {
  return {
    seal: jest.spyOn(CatalogMediaBindingSealApplicationService.prototype, 'sealForAcquisition'),
    grant: jest.spyOn(GrantCapturedAcquisition.prototype, 'grantCapturedAcquisition'),
  };
}

function traceHistorical(): HistoricalTrace {
  return jest.spyOn(
    TypeOrmCatalogCommerceHistoricalOrderSnapshotsPort.prototype,
    'lockImmutableOrderSnapshots',
  );
}

function unexpectedClock(): never {
  throw new Error('Completed receipt must replay before consulting the clock.');
}

function offsetInstant(instant: string, milliseconds: number): string {
  return new Date(Date.parse(instant) + milliseconds).toISOString();
}

async function pollUntil(observe: () => Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + 7000;
  do {
    if (await observe()) return true;
    await delay(100);
  } while (Date.now() < deadline);
  return false;
}

function summary(
  examined: number,
  expired: number,
  skippedNotEligible: number,
): ReconcileExpiredReservationsResult {
  return { examined, expired, skippedNotEligible, failures: 0 };
}

type FinishedStatus = 'CAPTURED' | 'RELEASED' | 'EXPIRED';

function terminalBody(
  order: ReservedOrder,
  status: FinishedStatus,
  instant: string,
): TerminalResponse {
  return {
    data: {
      orderId: order.orderId,
      reservationId: order.reservationId,
      status,
      currencyCode: 'USD',
      totalMinorUnits: orderPrice,
      capturedAt: status === 'CAPTURED' ? instant : null,
      releasedAt: status === 'RELEASED' ? instant : null,
      expiredAt: status === 'EXPIRED' ? instant : null,
    },
  };
}

function expectMovement(
  after: WorkflowGraph,
  before: WorkflowGraph,
  status: FinishedStatus,
  instant: string,
): void {
  const timestamp = new Date(instant);
  const capturedAt = status === 'CAPTURED' ? timestamp : null;
  const releasedAt = status === 'RELEASED' ? timestamp : null;
  const expiredAt = status === 'EXPIRED' ? timestamp : null;
  expect(after).toMatchObject({
    origin_receipt_id: before.origin_receipt_id,
    account_id: before.account_id,
    order_status: status,
    order_version: before.order_version + 1,
    attempt_state: status,
    attempt_version: before.attempt_version + 1,
    reservation_state: status,
    reservation_version: before.reservation_version + 1,
    account_version: before.account_version + 1,
    available: status === 'CAPTURED' ? funding - orderPrice : funding,
    held: 0,
    captured: status === 'CAPTURED' ? orderPrice : 0,
    captured_at: capturedAt,
    released_at: releasedAt,
    expired_at: expiredAt,
    attempt_captured_at: capturedAt,
    attempt_released_at: releasedAt,
    attempt_expired_at: expiredAt,
    deliveries: 0,
  });
}

function expectCaptureEvidence(graph: WorkflowGraph, order: ReservedOrder, instant: string): void {
  expect(graph.enrollments).toEqual([
    expect.objectContaining({
      learner_id: order.actor.id,
      course_id: order.courseId,
      acquired_course_revision_id: order.courseRevisionId,
      captured_order_id: order.orderId,
      captured_attempt_reservation_id: order.reservationId,
      status: 'ACTIVE',
    }),
  ]);
  expect(Date.parse(graph.enrollments[0]?.captured_at ?? '')).toBe(Date.parse(instant));
  expect(graph.outbox).toEqual([
    expect.objectContaining({
      order_id: order.orderId,
      state: 'PENDING',
      attempt_count: 0,
      payload_version: 1,
      payload_json: expect.any(String),
    }),
  ]);
  const [event] = graph.outbox;
  if (event === undefined) throw new Error('Expected a durable capture notification.');
  expect(JSON.parse(event.payload_json)).toEqual({
    schemaVersion: 1,
    eventId: event.id,
    orderId: order.orderId,
    actorId: order.actor.id,
    currencyCode: 'USD',
    totalMinorUnits: orderPrice,
    capturedAt: instant,
  });
}

function expectProblem(response: Response | undefined, status: number, code: string): void {
  expect(response?.status).toBe(status);
  expect(response?.type).toBe('application/problem+json');
  expect(response?.body).toEqual({
    type: 'about:blank',
    title: expect.any(String),
    status,
    code,
    detail: expect.any(String),
    requestId: expect.any(String),
  });
}
