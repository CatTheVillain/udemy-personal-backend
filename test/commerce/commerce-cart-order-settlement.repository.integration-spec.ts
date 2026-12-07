import { randomUUID } from 'node:crypto';

import type { EntityManager } from 'typeorm';

import {
  prepareAcceptedCatalogLater,
  publishCatalogLaterWithManager,
} from '../fixtures/catalog-publication-lock.fixture';
import {
  attemptRecord,
  lockPurchasablePair,
  newGraph,
  orderItem,
  orderRecord,
  publishPair,
  rawRow,
  repositories,
  reservationRecord,
  seedGraph,
  table,
  type CommerceTable,
  type ItemPair,
} from './commerce-cart-order-settlement.fixture';
import {
  admitReceipt,
  completeReceipt,
  FundingLedgerFixture,
  pendingReceipt,
  reservedAt,
  reserveSuccess,
  type PurchaseGraph,
} from './commerce-funding-ledger.fixture';

const terminalAt = '2026-11-04T12:55:00.000Z';
const maximumVersion = 2_147_483_647;
const terminalStates = ['CAPTURED', 'RELEASED', 'EXPIRED'] as const;
type TerminalState = 'CAPTURED' | 'RELEASED' | 'EXPIRED';
type SafeCommerceError = 'CommercePersistenceError' | 'CommercePersistenceInvariantError';

async function expectSafeCommerceError(
  operation: Promise<unknown>,
  area: SafeCommerceError,
): Promise<void> {
  try {
    await operation;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const message =
      area === 'CommercePersistenceError'
        ? 'Commerce persistence failed.'
        : 'Commerce persistence invariant failed.';
    expect(error.name).toBe(area);
    expect(error.message).toBe(message);
    expect(Reflect.ownKeys(error).sort()).toStrictEqual(['message', 'name', 'stack']);
    for (const field of ['driverError', 'query', 'parameters', 'cause']) {
      expect(field in error).toBe(false);
    }
    expect(error.stack).not.toMatch(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i);
    return;
  }
  throw new Error('Expected a safe Commerce persistence rejection.');
}

interface TerminalInstants {
  readonly capturedAt: string | null;
  readonly releasedAt: string | null;
  readonly expiredAt: string | null;
}

function terminalInstants(destination: TerminalState): TerminalInstants {
  return {
    capturedAt: destination === 'CAPTURED' ? terminalAt : null,
    releasedAt: destination === 'RELEASED' ? terminalAt : null,
    expiredAt: destination === 'EXPIRED' ? terminalAt : null,
  };
}

describe('Commerce repository persistence on migrated PostgreSQL', () => {
  let database: FundingLedgerFixture;

  beforeAll(async () => {
    database = await FundingLedgerFixture.start();
    process.stdout.write(`BCM001-P3 repository ${database.schemaName}\n`);
  });

  afterAll(async () => {
    await database?.stop();
  });

  it('BCM001-P3-02 keeps each Cart current and isolates actor-scoped reads and membership outcomes', async () => {
    const actorId = randomUUID();
    const foreignActorId = randomUUID();
    const absentActorId = randomUUID();
    const courseIds = [randomUUID(), randomUUID(), randomUUID()].sort();
    const [firstCourse, secondCourse, removeCourse] = courseIds;
    if (!firstCourse || !secondCourse || !removeCourse) throw new Error('Expected three courses.');
    await database.source.transaction('READ COMMITTED', async (manager) => {
      const { carts, cartItems } = repositories(manager);
      await expect(carts.lockCurrent({ actorId })).resolves.toBeNull();
      await expect(carts.lockCurrent({ actorId: absentActorId })).resolves.toBeNull();
      await expect(
        manager.query(
          `SELECT id FROM ${table(database, 'commerce_carts')} WHERE actor_id = ANY($1)`,
          [[actorId, absentActorId]],
        ),
      ).resolves.toStrictEqual([]);
      const original = await carts.findOrCreateLocked({ actorId });
      expect(original).toStrictEqual({
        id: expect.stringMatching(/^[a-f0-9-]{36}$/),
        actorId,
        createdAt: new Date(original.createdAt).toISOString(),
        updatedAt: original.createdAt,
        version: 0,
      });
      await expect(carts.findOrCreateLocked({ actorId })).resolves.toStrictEqual(original);
      await expect(carts.lockCurrent({ actorId })).resolves.toStrictEqual(original);
      const other = await carts.findOrCreateLocked({ actorId: foreignActorId });
      expect(other.id).not.toBe(original.id);
      const addSecond = await cartItems.add({ cartId: original.id, courseId: secondCourse });
      const addFirst = await cartItems.add({ cartId: original.id, courseId: firstCourse });
      const addForeign = await cartItems.add({ cartId: other.id, courseId: firstCourse });
      if (addFirst.kind !== 'ADDED' || addSecond.kind !== 'ADDED' || addForeign.kind !== 'ADDED') {
        throw new Error('Expected independently persisted Cart membership.');
      }
      for (const added of [addFirst, addSecond, addForeign]) {
        expect(added.item).toStrictEqual({
          id: expect.stringMatching(/^[a-f0-9-]{36}$/),
          cartId: added === addForeign ? other.id : original.id,
          courseId: added === addSecond ? secondCourse : firstCourse,
          quantity: 1,
          createdAt: new Date(added.item.createdAt).toISOString(),
          updatedAt: added.item.createdAt,
          version: 0,
        });
      }
      await expect(
        cartItems.add({ cartId: original.id, courseId: firstCourse }),
      ).resolves.toStrictEqual({ kind: 'DUPLICATE' });
      await expect(
        cartItems.remove({ cartId: original.id, courseId: removeCourse }),
      ).resolves.toStrictEqual({ kind: 'MISSING' });
      await expect(
        cartItems.add({ cartId: original.id, courseId: removeCourse }),
      ).resolves.toMatchObject({ kind: 'ADDED' });
      await expect(
        cartItems.remove({ cartId: original.id, courseId: removeCourse }),
      ).resolves.toStrictEqual({ kind: 'REMOVED' });
      await expect(
        cartItems.remove({ cartId: original.id, courseId: removeCourse }),
      ).resolves.toStrictEqual({ kind: 'MISSING' });
      const expectedItems = [addFirst.item, addSecond.item];
      await expect(cartItems.listLocked({ cartId: original.id })).resolves.toStrictEqual(
        expectedItems,
      );
      await expect(
        carts.clear({ cartId: randomUUID(), expectedVersion: 0 }),
      ).resolves.toStrictEqual({ kind: 'MISSING' });
      await expect(carts.clear({ cartId: original.id, expectedVersion: 1 })).resolves.toStrictEqual(
        { kind: 'VERSION_MISMATCH' },
      );
      await expect(cartItems.listLocked({ cartId: original.id })).resolves.toStrictEqual(
        expectedItems,
      );
      await expect(carts.lockCurrent({ actorId })).resolves.toStrictEqual(original);
      const clear = await carts.clear({ cartId: original.id, expectedVersion: original.version });
      if (clear.kind !== 'CLEARED') throw new Error('Expected Cart clear.');
      expect(clear.cart).toStrictEqual({
        ...original,
        version: 1,
        updatedAt: new Date(clear.cart.updatedAt).toISOString(),
      });
      expect(Date.parse(clear.cart.updatedAt)).toBeGreaterThanOrEqual(
        Date.parse(original.updatedAt),
      );
      await expect(carts.lockCurrent({ actorId })).resolves.toStrictEqual(clear.cart);
      await expect(cartItems.listLocked({ cartId: original.id })).resolves.toStrictEqual([]);
      await expect(carts.lockCurrent({ actorId: foreignActorId })).resolves.toStrictEqual(other);
      await expect(cartItems.listLocked({ cartId: other.id })).resolves.toStrictEqual([
        addForeign.item,
      ]);
    });
    await database.withFreshObserver(async ({ manager }) => {
      await expect(
        manager.query(
          `SELECT actor_id AS actor, version,
         (SELECT count(*)::int FROM ${table(database, 'commerce_cart_items')} i WHERE i.cart_id = c.id) AS items
         FROM ${table(database, 'commerce_carts')} c WHERE actor_id = ANY($1)`,
          [[actorId, foreignActorId, absentActorId]],
        ),
      ).resolves.toEqual(
        expect.arrayContaining([
          { actor: actorId, version: 1, items: 0 },
          { actor: foreignActorId, version: 0, items: 1 },
        ]),
      );
    });
  });

  it('BCM001-P3-03 stores supplied immutable values and stable position/id order through Catalog republication and Order transition', async () => {
    const accepted = await prepareAcceptedCatalogLater(database.source, database.schemaName, 70);
    const original = {
      courseId: accepted.courseId,
      courseRevisionId: accepted.publishedRevisionId,
    };
    const otherPair = await publishPair(database);
    const finalPair = await publishPair(database);
    const graph = await newGraph(database);
    const order = orderRecord(graph);
    const first = {
      ...orderItem(order.id, original, 4, 19),
      id: '53000000-0000-4000-8000-000000000003',
    };
    const second = {
      ...orderItem(order.id, otherPair, 4, 0),
      id: '53000000-0000-4000-8000-000000000002',
    };
    const third = orderItem(order.id, finalPair, 2, 1);
    const ordered = [third, second, first];
    await database.source.transaction(async (manager) => {
      const { orders, orderItems, carts } = repositories(manager);
      await expect(carts.lockCurrent({ actorId: graph.account.actorId })).resolves.toMatchObject({
        id: graph.cartId,
      });
      for (const pair of [original, otherPair, finalPair].sort((a, b) =>
        a.courseId.localeCompare(b.courseId),
      )) {
        await lockPurchasablePair(manager, graph.account.actorId, pair);
      }
      await expect(orders.create({ order })).resolves.toStrictEqual({ kind: 'CREATED', order });
      await expect(
        orders.create({ order: { ...order, totalMinorUnits: 200 } }),
      ).resolves.toStrictEqual({ kind: 'DUPLICATE' });
      await expect(orders.findLocked({ orderId: order.id })).resolves.toStrictEqual(order);
      await expect(orders.findLocked({ orderId: randomUUID() })).resolves.toBeNull();
      for (const item of [first, second, third]) {
        await expect(orderItems.insert({ item })).resolves.toStrictEqual({
          kind: 'INSERTED',
          item,
        });
      }
      await expect(
        orderItems.insert({
          item: { ...first, id: randomUUID(), unitPriceMinorUnits: 99, lineTotalMinorUnits: 99 },
        }),
      ).resolves.toStrictEqual({ kind: 'DUPLICATE' });
      await expect(orderItems.listLocked({ orderId: randomUUID() })).resolves.toStrictEqual([]);
      await expect(orderItems.listLocked({ orderId: order.id })).resolves.toStrictEqual(ordered);
    });
    await database.source.transaction(async (manager) => {
      const newRevision = await publishCatalogLaterWithManager(manager, accepted);
      expect(newRevision).not.toBe(original.courseRevisionId);
    });
    // An unexpected PK overlap and a revision binding failure are neither membership duplicates nor successful writes.
    const unused = await publishPair(database);
    for (const item of [
      { ...first, ...unused },
      { ...orderItem(order.id, unused, 5, 20), courseRevisionId: original.courseRevisionId },
    ]) {
      await expectSafeCommerceError(
        database.source.transaction(async (manager) => {
          const { orders, orderItems } = repositories(manager);
          await orders.findLocked({ orderId: order.id });
          return orderItems.insert({ item });
        }),
        'CommercePersistenceError',
      );
    }
    await database.source.transaction(async (manager) => {
      const { orders } = repositories(manager);
      await expect(
        orders.transition({
          orderId: order.id,
          fromState: 'RESERVED',
          toState: 'CAPTURED',
          at: terminalAt,
          expectedVersion: 1,
        }),
      ).resolves.toStrictEqual({
        kind: 'TRANSITIONED',
        order: { ...order, status: 'CAPTURED', updatedAt: terminalAt, version: 2 },
      });
    });
    const lateLine = orderItem(order.id, unused, 5, 20);
    let reachedInsertion = false;
    const insertion = database.source.transaction(async (manager) => {
      await lockPurchasablePair(manager, graph.account.actorId, unused);
      const { orders, orderItems } = repositories(manager);
      await expect(orders.findLocked({ orderId: order.id })).resolves.toStrictEqual({
        ...order,
        status: 'CAPTURED',
        updatedAt: terminalAt,
        version: 2,
      });
      reachedInsertion = true;
      return orderItems.insert({ item: lateLine });
    });
    const [insertionResult] = await Promise.allSettled([insertion]);
    const durableLines = await database.withFreshObserver(async (runner) => {
      await runner.startTransaction();
      try {
        return await repositories(runner.manager).orderItems.listLocked({ orderId: order.id });
      } finally {
        await runner.rollbackTransaction();
      }
    });
    expect(reachedInsertion).toBe(true);
    expect({
      outcome: insertionResult.status === 'fulfilled' ? insertionResult.value.kind : 'rejected',
      durableLines,
    }).toStrictEqual({ outcome: 'rejected', durableLines: ordered });
    await expectSafeCommerceError(insertion, 'CommercePersistenceError');
  });

  it('BCM001-P3-04 creates bound Attempt and Reservation and distinguishes duplicate, FK failure and missing lock', async () => {
    const graph = await newGraph(database);
    const { source } = database;
    await source.transaction(async (manager) => {
      await admitReceipt(manager, graph.receipt);
      await database.insertOrderAndAttempt(manager, {
        ...graph,
        orderId: randomUUID(),
        attemptId: randomUUID(),
      });
      const { orders, attempts, reservations, carts, funding } = repositories(manager);
      await carts.lockCurrent({ actorId: graph.account.actorId });
      await expect(orders.create({ order: orderRecord(graph) })).resolves.toStrictEqual({
        kind: 'CREATED',
        order: orderRecord(graph),
      });
      await funding.findLocked({ actorId: graph.account.actorId, currencyCode: 'USD' });
      const attempt = attemptRecord(graph);
      const reservation = reservationRecord(graph);
      await expect(attempts.create({ attempt })).resolves.toStrictEqual({
        kind: 'CREATED',
        attempt,
      });
      await expect(
        attempts.create({ attempt: { ...attempt, id: randomUUID() } }),
      ).resolves.toStrictEqual({ kind: 'DUPLICATE' });
      await expect(reservations.create({ reservation })).resolves.toStrictEqual({
        kind: 'CREATED',
        reservation,
      });
      await expect(
        reservations.create({ reservation: { ...reservation, id: randomUUID() } }),
      ).resolves.toStrictEqual({ kind: 'DUPLICATE' });
      await expect(
        reservations.findLocked({ reservationId: reservation.id }),
      ).resolves.toStrictEqual(reservation);
      await expect(reservations.findLocked({ reservationId: randomUUID() })).resolves.toBeNull();
      await expect(attempts.findLocked({ attemptId: attempt.id })).resolves.toStrictEqual(attempt);
      await expect(attempts.findLocked({ attemptId: randomUUID() })).resolves.toBeNull();
      await completeReceipt(manager, graph.receipt, reserveSuccess(graph));
    });
    await expectSafeCommerceError(
      source.transaction(async (manager) =>
        repositories(manager).attempts.create({
          attempt: { ...attemptRecord(graph), id: randomUUID(), orderId: randomUUID() },
        }),
      ),
      'CommercePersistenceError',
    );
  });

  it.each(terminalStates)(
    'BCM001-P3-04 transitions all three rows once to %s and preserves all other fields',
    async (toState) => {
      const graph = await seedGraph(database);
      const order = orderRecord(graph);
      const reservation = reservationRecord(graph);
      const attempt = attemptRecord(graph);
      const instants = terminalInstants(toState);
      const movedOrder = { ...order, status: toState, updatedAt: terminalAt, version: 2 };
      const movedReservation = { ...reservation, ...instants, state: toState, version: 2 };
      const movedAttempt = { ...attempt, ...instants, state: toState, version: 2 };
      await database.source.transaction(async (manager) => {
        const { orders, reservations, attempts, funding, receipts } = repositories(manager);
        await receipts.findLocked({ receiptId: graph.receipt.id });
        await orders.findLocked({ orderId: order.id });
        await funding.findLocked({ actorId: graph.account.actorId, currencyCode: 'USD' });
        await reservations.findLocked({ reservationId: reservation.id });
        await attempts.findLocked({ attemptId: attempt.id });
        const input = {
          fromState: 'RESERVED',
          toState,
          at: terminalAt,
          expectedVersion: 1,
        } as const;
        await expect(orders.transition({ ...input, orderId: order.id })).resolves.toStrictEqual({
          kind: 'TRANSITIONED',
          order: movedOrder,
        });
        await expect(
          reservations.transition({ ...input, reservationId: reservation.id }),
        ).resolves.toStrictEqual({ kind: 'TRANSITIONED', reservation: movedReservation });
        await expect(
          attempts.transition({ ...input, attemptId: attempt.id }),
        ).resolves.toStrictEqual({ kind: 'TRANSITIONED', attempt: movedAttempt });
      });
      await database.withFreshObserver(async (runner) => {
        await runner.startTransaction();
        try {
          const { orders, reservations, attempts } = repositories(runner.manager);
          await expect(orders.findLocked({ orderId: order.id })).resolves.toStrictEqual(movedOrder);
          await expect(
            reservations.findLocked({ reservationId: reservation.id }),
          ).resolves.toStrictEqual(movedReservation);
          await expect(attempts.findLocked({ attemptId: attempt.id })).resolves.toStrictEqual(
            movedAttempt,
          );
        } finally {
          await runner.rollbackTransaction();
        }
      });
    },
  );

  it('BCM001-P3-04 isolates wrong source, illegal edge, stale and missing outcomes, and rejects int32 overflow without writes', async () => {
    const graph = await seedGraph(database);
    const subjects = [
      {
        name: 'commerce_orders' as const,
        id: graph.orderId,
        transition: (manager: EntityManager, input: Transition) =>
          repositories(manager).orders.transition({ ...input, orderId: graph.orderId }),
        missing: (manager: EntityManager, input: Transition) =>
          repositories(manager).orders.transition({ ...input, orderId: randomUUID() }),
      },
      {
        name: 'commerce_attempt_reservations' as const,
        id: graph.reservationId,
        transition: (manager: EntityManager, input: Transition) =>
          repositories(manager).reservations.transition({
            ...input,
            reservationId: graph.reservationId,
          }),
        missing: (manager: EntityManager, input: Transition) =>
          repositories(manager).reservations.transition({ ...input, reservationId: randomUUID() }),
      },
      {
        name: 'commerce_settlement_attempts' as const,
        id: graph.attemptId,
        transition: (manager: EntityManager, input: Transition) =>
          repositories(manager).attempts.transition({ ...input, attemptId: graph.attemptId }),
        missing: (manager: EntityManager, input: Transition) =>
          repositories(manager).attempts.transition({ ...input, attemptId: randomUUID() }),
      },
    ];
    const legal = {
      fromState: 'RESERVED',
      toState: 'CAPTURED',
      at: terminalAt,
      expectedVersion: 1,
    } as const;
    for (const subject of subjects) {
      const snapshot = await rawRow(database.source.manager, database, subject.name, subject.id);
      const stateColumn = subject.name === 'commerce_orders' ? 'status' : 'state';
      expect(snapshot).toMatchObject([{ [stateColumn]: 'RESERVED', version: 1 }]);
      await database.source.transaction(async (manager) => {
        await expect(subject.missing(manager, legal)).resolves.toStrictEqual({ kind: 'MISSING' });
        await expect(
          subject.transition(manager, { ...legal, expectedVersion: 0 }),
        ).resolves.toStrictEqual({ kind: 'VERSION_MISMATCH' });
        await expect(
          subject.transition(manager, { ...legal, toState: 'RESERVED' }),
        ).resolves.toStrictEqual({ kind: 'ILLEGAL_STATE' });
        await expect(
          subject.transition(manager, { ...legal, fromState: 'RELEASED' }),
        ).resolves.toStrictEqual({ kind: 'ILLEGAL_STATE' });
      });
      await database.withFreshObserver(async ({ manager }) => {
        await expect(rawRow(manager, database, subject.name, subject.id)).resolves.toStrictEqual(
          snapshot,
        );
      });
      const terminalSet = subject.name === 'commerce_orders' ? '' : ', released_at = $2';
      await database.source.query(
        `UPDATE ${table(database, subject.name)} SET ${stateColumn} = 'RELEASED'${terminalSet} WHERE id = $1`,
        subject.name === 'commerce_orders' ? [subject.id] : [subject.id, terminalAt],
      );
      const released = await rawRow(database.source.manager, database, subject.name, subject.id);
      await database.source.transaction(async (manager) => {
        await expect(subject.transition(manager, legal)).resolves.toStrictEqual({
          kind: 'ILLEGAL_STATE',
        });
      });
      await expect(
        rawRow(database.source.manager, database, subject.name, subject.id),
      ).resolves.toStrictEqual(released);
      const terminalReset = subject.name === 'commerce_orders' ? '' : ', released_at = NULL';
      await database.source.query(
        `UPDATE ${table(database, subject.name)} SET ${stateColumn} = 'RESERVED', version = $2${terminalReset} WHERE id = $1`,
        [subject.id, maximumVersion],
      );
      const overflow = await rawRow(database.source.manager, database, subject.name, subject.id);
      await database.source.transaction(async (manager) => {
        await expect(subject.transition(manager, legal)).resolves.toStrictEqual({
          kind: 'VERSION_MISMATCH',
        });
      });
      await expect(
        database.source.transaction(async (manager) => {
          await subject.transition(manager, { ...legal, expectedVersion: maximumVersion });
        }),
      ).rejects.toBeInstanceOf(Error);
      await database.withFreshObserver(async ({ manager }) => {
        await expect(rawRow(manager, database, subject.name, subject.id)).resolves.toStrictEqual(
          overflow,
        );
      });
    }
  });

  it('BCM001-P3-05 returns scoped persisted hints and applies every binding predicate before candidate limits', async () => {
    const before = '2026-11-04T12:45:00.000Z';
    const cut = '2026-11-04T12:46:00.000Z';
    const after = '2026-11-04T12:46:00.001Z';
    const pairs = [await publishPair(database), await publishPair(database)];
    const due = await seedGraph(database, pairs, cut, '51000000-0000-4000-8000-000000000001');
    const tied = await seedGraph(database, [], cut, '51000000-0000-4000-8000-000000000002');
    const future = await seedGraph(database, pairs, after);
    const wrongAccount = await seedGraph(database, [], before);
    const wrongActorReceipt = await seedGraph(database, [], before);
    const wrongOperation = await seedGraph(database, [], before);
    const wrongCurrency = await seedGraph(database, [], before);
    const wrongAmount = await seedGraph(database, [], before);
    const terminalAttempt = await seedGraph(database, [], before);
    const terminalReservation = await seedGraph(database, [], before);
    const terminalOrder = await seedGraph(database, [], before);
    const foreignActor = future.account.actorId;
    const incorrectReceipt = pendingReceipt(wrongOperation.account.actorId, 'RELEASE');
    await database.source.transaction(async (manager) => {
      await admitReceipt(manager, incorrectReceipt);
      await completeReceipt(manager, incorrectReceipt, {
        kind: 'RELEASE_PROBLEM',
        status: 404,
        code: 'order_not_found',
      });
    });
    const change = (
      name: CommerceTable,
      column: string,
      id: string,
      value: string | number,
    ): Promise<unknown> =>
      database.source.query(`UPDATE ${table(database, name)} SET ${column} = $1 WHERE id = $2`, [
        value,
        id,
      ]);
    await change(
      'commerce_attempt_reservations',
      'account_id',
      wrongAccount.reservationId,
      future.account.id,
    );
    await change(
      'commerce_attempt_reservations',
      'origin_receipt_id',
      wrongActorReceipt.reservationId,
      future.receipt.id,
    );
    await change(
      'commerce_attempt_reservations',
      'origin_receipt_id',
      wrongOperation.reservationId,
      incorrectReceipt.id,
    );
    await change('commerce_orders', 'currency_code', wrongCurrency.orderId, 'EUR');
    await change(
      'commerce_attempt_reservations',
      'held_minor_units',
      wrongAmount.reservationId,
      21,
    );
    await change('commerce_settlement_attempts', 'state', terminalAttempt.attemptId, 'RELEASED');
    await change(
      'commerce_attempt_reservations',
      'state',
      terminalReservation.reservationId,
      'RELEASED',
    );
    await change('commerce_orders', 'status', terminalOrder.orderId, 'RELEASED');
    const { orders, reservations } = repositories(database.source.manager);
    await expect(
      orders.readActorScopedTerminalRouting({ orderId: randomUUID(), actorId: foreignActor }),
    ).resolves.toBeNull();
    await expect(
      orders.readActorScopedTerminalRouting({ orderId: due.orderId, actorId: foreignActor }),
    ).resolves.toBeNull();
    await expect(
      orders.readActorScopedTerminalRouting({ orderId: due.orderId, actorId: due.account.actorId }),
    ).resolves.toStrictEqual({
      ...hintIdentity(due),
      immutableOrderItems: pairs,
    });
    await expect(
      orders.readActorScopedTerminalRouting({
        orderId: tied.orderId,
        actorId: tied.account.actorId,
      }),
    ).resolves.toStrictEqual({
      ...hintIdentity(tied),
      immutableOrderItems: [],
    });
    for (const invalid of [
      wrongAccount,
      wrongActorReceipt,
      wrongOperation,
      wrongCurrency,
      wrongAmount,
    ]) {
      await expect(
        orders.readActorScopedTerminalRouting({ orderId: invalid.orderId, actorId: foreignActor }),
      ).resolves.toBeNull();
      await expectSafeCommerceError(
        orders.readActorScopedTerminalRouting({
          orderId: invalid.orderId,
          actorId: invalid.account.actorId,
        }),
        'CommercePersistenceInvariantError',
      );
    }
    await expect(
      reservations.selectExpiryCandidates({ selectionBefore: before, limit: 1 }),
    ).resolves.toStrictEqual([]);
    await expect(
      reservations.selectExpiryCandidates({ selectionBefore: cut, limit: 1 }),
    ).resolves.toStrictEqual([expiryCandidate(due, cut, pairs)]);
    await expect(
      reservations.selectExpiryCandidates({ selectionBefore: cut, limit: 100 }),
    ).resolves.toStrictEqual([expiryCandidate(due, cut, pairs), expiryCandidate(tied, cut, [])]);
    await expect(
      reservations.selectExpiryCandidates({ selectionBefore: after, limit: 100 }),
    ).resolves.toStrictEqual([
      expiryCandidate(due, cut, pairs),
      expiryCandidate(tied, cut, []),
      expiryCandidate(future, after, pairs),
    ]);
    for (const limit of [0, 101, 1.5]) {
      await expect(
        reservations.selectExpiryCandidates({ selectionBefore: cut, limit }),
      ).rejects.toBeInstanceOf(Error);
    }
  });

  it('BCM001-P3-05 treats a missing required owned graph as internally invalid without disclosing it to another actor', async () => {
    const graph = await newGraph(database);
    await database.source.transaction(async (manager) => {
      await database.insertOrderAndAttempt(manager, graph);
    });
    const { orders } = repositories(database.source.manager);
    await expect(
      orders.readActorScopedTerminalRouting({ orderId: graph.orderId, actorId: randomUUID() }),
    ).resolves.toBeNull();
    await expectSafeCommerceError(
      orders.readActorScopedTerminalRouting({
        orderId: graph.orderId,
        actorId: graph.account.actorId,
      }),
      'CommercePersistenceInvariantError',
    );
  });
});

interface Transition {
  readonly fromState: 'RESERVED' | TerminalState;
  readonly toState: 'RESERVED' | TerminalState;
  readonly at: string;
  readonly expectedVersion: number;
}

interface RoutingIdentity {
  readonly orderId: string;
  readonly actorId: string;
  readonly attemptId: string;
  readonly reservationId: string;
  readonly accountId: string;
  readonly originReceiptId: string;
}

function hintIdentity(graph: PurchaseGraph): RoutingIdentity {
  return {
    orderId: graph.orderId,
    actorId: graph.account.actorId,
    attemptId: graph.attemptId,
    reservationId: graph.reservationId,
    accountId: graph.account.id,
    originReceiptId: graph.receipt.id,
  };
}

function expiryCandidate(
  graph: PurchaseGraph,
  expiresAt: string,
  orderItems: readonly ItemPair[],
): object {
  return {
    ...hintIdentity(graph),
    reservationState: 'RESERVED',
    attemptState: 'RESERVED',
    expiresAt,
    orderItems,
  };
}
