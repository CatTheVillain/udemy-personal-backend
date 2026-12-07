import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import type { EntityManager, QueryRunner } from 'typeorm';

import { TypeOrmCatalogCommerceSnapshotFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-commerce-snapshot.factory';
import type { Cart } from '../../src/modules/commerce/domain/cart.types';
import type { SettlementState } from '../../src/modules/commerce/domain/settlement-attempt.types';
import { backendPid } from '../fixtures/catalog-publication-lock.fixture';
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
  expiresAt,
  FundingLedgerFixture,
  reserveSuccess,
  type PurchaseGraph,
} from './commerce-funding-ledger.fixture';

interface RowTarget {
  readonly name: CommerceTable;
  readonly id: string;
}

interface LockActivity {
  readonly blockers: readonly number[];
  readonly query: string;
  readonly wait: string | null;
}

interface TransactionPair {
  readonly holder: QueryRunner;
  readonly contender: QueryRunner;
  readonly observer: QueryRunner;
  readonly holderPid: number;
  readonly contenderPid: number;
  trackContender<Result>(operation: Promise<Result>): Promise<Result>;
}

const terminalAt = '2026-11-04T12:55:00.000Z';

describe('Commerce transaction boundaries on migrated PostgreSQL', () => {
  let database: FundingLedgerFixture;

  beforeAll(async () => {
    database = await FundingLedgerFixture.start();
    process.stdout.write(`BCM001-P3 concurrency ${database.schemaName}\n`);
  });

  afterAll(async () => {
    await database?.stop();
  });

  async function withTransactions(
    action: (connections: TransactionPair) => Promise<void>,
  ): Promise<void> {
    const holder = database.source.createQueryRunner();
    const contender = database.source.createQueryRunner();
    const contenderSettlements: Promise<unknown>[] = [];
    const failures: unknown[] = [];
    function trackContender<Result>(operation: Promise<Result>): Promise<Result> {
      // Observe rejection immediately, but still return the original promise to the test.
      contenderSettlements.push(Promise.allSettled([operation]));
      return operation;
    }
    try {
      await holder.connect();
      await contender.connect();
      for (const runner of [holder, contender]) {
        await runner.startTransaction('READ COMMITTED');
        await runner.query("SET LOCAL statement_timeout = '12s'");
        await runner.query("SET LOCAL lock_timeout = '9s'");
        await expect(runner.query('SHOW transaction_isolation')).resolves.toStrictEqual([
          { transaction_isolation: 'read committed' },
        ]);
      }
      const holderPid = await backendPid(holder);
      const contenderPid = await backendPid(contender);
      await database.withFreshObserver(async (observer) => {
        expect(new Set([holderPid, contenderPid, await backendPid(observer)]).size).toBe(3);
        try {
          await action({ holder, contender, observer, holderPid, contenderPid, trackContender });
        } catch (error) {
          failures.push(error);
        }
      });
    } catch (error) {
      failures.push(error);
    } finally {
      // A failed test can leave the contender blocked on the holder. Drain it before touching its runner.
      if (holder.isTransactionActive) {
        await holder.rollbackTransaction().catch((error: unknown) => failures.push(error));
      }
      await Promise.all(contenderSettlements);
      if (contender.isTransactionActive) {
        await contender.rollbackTransaction().catch((error: unknown) => failures.push(error));
      }
      await Promise.all(
        [holder, contender].map((runner) =>
          runner.release().catch((error: unknown) => failures.push(error)),
        ),
      );
    }
    if (failures.length > 0) throw failures[0];
  }

  function probe(runner: QueryRunner, row: RowTarget): Promise<unknown> {
    return runner.query(
      `SELECT id FROM ${table(database, row.name)} WHERE id = $1 FOR UPDATE NOWAIT`,
      [row.id],
    );
  }

  async function waitOn(connection: TransactionPair, statement: RegExp): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const [activity] = await connection.observer.manager.query<LockActivity[]>(
        `SELECT wait_event_type AS wait, query, pg_blocking_pids(pid) AS blockers
         FROM pg_stat_activity WHERE pid = $1`,
        [connection.contenderPid],
      );
      if (
        activity?.wait === 'Lock' &&
        activity.blockers.includes(connection.holderPid) &&
        statement.test(activity.query)
      ) {
        process.stdout.write(
          `BCM001-P3 PostgreSQL lock wait holder=${connection.holderPid} contender=${connection.contenderPid} statement=${statement.source}\n`,
        );
        return;
      }
      await delay(25);
    }
    throw new Error(
      `Expected actual PostgreSQL blocker ${connection.holderPid} on ${connection.contenderPid} for ${statement.source}.`,
    );
  }

  it('BCM001-P3-02 converges concurrent first writers and locks the same committed winner without rewriting it', async () => {
    const actorId = randomUUID();
    await withTransactions(async (connection) => {
      const { holder, contender, observer } = connection;
      const first = await repositories(holder.manager).carts.findOrCreateLocked({ actorId });
      const row = { name: 'commerce_carts', id: first.id } as const;
      await expect(rawRow(observer.manager, database, row.name, row.id)).resolves.toStrictEqual([]);
      const second = connection.trackContender(
        repositories(contender.manager).carts.findOrCreateLocked({ actorId }),
      );
      await waitOn(connection, /insert\s+into[\s\S]*commerce_carts/i);
      await holder.commitTransaction();
      await expect(second).resolves.toStrictEqual(first);
      await expect(probe(observer, row)).rejects.toMatchObject({ code: '55P03' });
      await contender.commitTransaction();
      await expect(probe(observer, row)).resolves.toStrictEqual([{ id: first.id }]);
      await expect(
        observer.query(
          `SELECT id, actor_id AS "actorId", created_at AS "createdAt", updated_at AS "updatedAt", version
         FROM ${table(database, row.name)} WHERE actor_id = $1`,
          [actorId],
        ),
      ).resolves.toStrictEqual([
        { ...first, createdAt: new Date(first.createdAt), updatedAt: new Date(first.updatedAt) },
      ]);
    });
  });

  it('BCM001-P3-06 drains a blocked contender on early failure and rolls back both writers', async () => {
    const actorId = randomUUID();
    const courseId = randomUUID();
    const holderFailure = new Error('Deliberate failure while the contender is blocked.');
    const contenderFailure = new Error('Deliberate failure after the contender writes.');
    let contenderWrote = false;
    await expect(
      withTransactions(async (connection) => {
        const { holder, contender } = connection;
        await repositories(holder.manager).carts.findOrCreateLocked({ actorId });
        connection.trackContender(
          (async () => {
            const { carts, cartItems } = repositories(contender.manager);
            const cart = await carts.findOrCreateLocked({ actorId });
            await expect(cartItems.add({ cartId: cart.id, courseId })).resolves.toMatchObject({
              kind: 'ADDED',
            });
            contenderWrote = true;
            throw contenderFailure;
          })(),
        );
        await waitOn(connection, /insert\s+into[\s\S]*commerce_carts/i);
        throw holderFailure;
      }),
    ).rejects.toBe(holderFailure);
    expect(contenderWrote).toBe(true);
    await database.withFreshObserver(async (observer) => {
      await expect(
        observer.query(`SELECT id FROM ${table(database, 'commerce_carts')} WHERE actor_id = $1`, [
          actorId,
        ]),
      ).resolves.toStrictEqual([]);
      await expect(
        observer.query(
          `SELECT id FROM ${table(database, 'commerce_cart_items')} WHERE course_id = $1`,
          [courseId],
        ),
      ).resolves.toStrictEqual([]);
    });
  });

  it.each([false, true])(
    'BCM001-P3-02 serializes competing membership after clear, previously populated=%s',
    async (populated) => {
      const actorId = randomUUID();
      const cartId = await database.seedCart(actorId);
      const originalCourse = randomUUID();
      const competingCourse = randomUUID();
      if (populated) {
        await database.source.transaction(async (manager) => {
          const { carts, cartItems } = repositories(manager);
          await carts.lockCurrent({ actorId });
          await expect(cartItems.add({ cartId, courseId: originalCourse })).resolves.toMatchObject({
            kind: 'ADDED',
          });
        });
      }
      await withTransactions(async (connection) => {
        const { holder, contender, observer } = connection;
        const { carts, cartItems } = repositories(holder.manager);
        await expect(carts.lockCurrent({ actorId })).resolves.toMatchObject({
          id: cartId,
          version: 1,
        });
        expect(await cartItems.listLocked({ cartId })).toHaveLength(populated ? 1 : 0);
        const clear = await carts.clear({ cartId, expectedVersion: 1 });
        expect(clear).toMatchObject({ kind: 'CLEARED', cart: { id: cartId, version: 2 } });
        const waiting = connection.trackContender(
          (async () => {
            const competitor = repositories(contender.manager);
            await expect(competitor.carts.lockCurrent({ actorId })).resolves.toMatchObject({
              id: cartId,
              version: 2,
            });
            return competitor.cartItems.add({ cartId, courseId: competingCourse });
          })(),
        );
        await waitOn(connection, /commerce_carts[\s\S]*for update/i);
        await expect(
          observer.query(
            `SELECT course_id FROM ${table(database, 'commerce_cart_items')} WHERE cart_id = $1`,
            [cartId],
          ),
        ).resolves.toStrictEqual(populated ? [{ course_id: originalCourse }] : []);
        await holder.commitTransaction();
        const added = await waiting;
        if (added.kind !== 'ADDED') throw new Error('Expected committed contender membership.');
        await contender.commitTransaction();
        await expect(
          observer.query(
            `SELECT c.version, i.id, i.course_id FROM ${table(database, 'commerce_carts')} c
         JOIN ${table(database, 'commerce_cart_items')} i ON i.cart_id = c.id WHERE c.id = $1`,
            [cartId],
          ),
        ).resolves.toStrictEqual([{ version: 2, id: added.item.id, course_id: competingCourse }]);
      });
    },
  );

  it('BCM001-P3-02/03/04 locks each returned header and child by primary key and leaves disjoint rows lockable', async () => {
    const pair = await publishPair(database);
    const otherPair = await publishPair(database);
    const graph = await seedGraph(database, [pair, otherPair]);
    const other = await seedGraph(database, [pair]);
    for (const candidate of [graph, other]) {
      await database.source.transaction(async (manager) => {
        const { carts, cartItems } = repositories(manager);
        await carts.lockCurrent({ actorId: candidate.account.actorId });
        await expect(
          cartItems.add({ cartId: candidate.cartId, courseId: pair.courseId }),
        ).resolves.toMatchObject({ kind: 'ADDED' });
        if (candidate === graph) {
          await expect(
            cartItems.add({ cartId: candidate.cartId, courseId: otherPair.courseId }),
          ).resolves.toMatchObject({ kind: 'ADDED' });
        }
      });
    }
    const disjoint = await database.source.transaction(async (manager) => {
      const { cartItems, orderItems } = repositories(manager);
      const [cartItem] = await cartItems.listLocked({ cartId: other.cartId });
      const [orderLine] = await orderItems.listLocked({ orderId: other.orderId });
      if (!cartItem || !orderLine) throw new Error('Expected actual disjoint items.');
      return { cartItem, orderLine };
    });
    await withTransactions(async ({ holder, observer }) => {
      const { carts, cartItems, orders, orderItems, attempts, reservations, receipts, funding } =
        repositories(holder.manager);
      await expect(carts.lockCurrent({ actorId: graph.account.actorId })).resolves.toMatchObject({
        id: graph.cartId,
      });
      const lockedCartItems = await cartItems.listLocked({ cartId: graph.cartId });
      expect(lockedCartItems).toHaveLength(2);
      await receipts.findLocked({ receiptId: graph.receipt.id });
      await expect(orders.findLocked({ orderId: graph.orderId })).resolves.toStrictEqual(
        orderRecord(graph),
      );
      const lockedOrderItems = await orderItems.listLocked({ orderId: graph.orderId });
      expect(lockedOrderItems).toHaveLength(2);
      await funding.findLocked({ actorId: graph.account.actorId, currencyCode: 'USD' });
      await expect(
        reservations.findLocked({ reservationId: graph.reservationId }),
      ).resolves.toStrictEqual(reservationRecord(graph));
      await expect(attempts.findLocked({ attemptId: graph.attemptId })).resolves.toStrictEqual(
        attemptRecord(graph),
      );
      const exact: RowTarget[] = [
        { name: 'commerce_carts', id: graph.cartId },
        ...lockedCartItems.map((item): RowTarget => ({ name: 'commerce_cart_items', id: item.id })),
        { name: 'commerce_orders', id: graph.orderId },
        ...lockedOrderItems.map((item): RowTarget => ({
          name: 'commerce_order_items',
          id: item.id,
        })),
        { name: 'commerce_attempt_reservations', id: graph.reservationId },
        { name: 'commerce_settlement_attempts', id: graph.attemptId },
      ];
      for (const target of exact) {
        // Observer stays in autocommit; each failed NOWAIT probe has its own transaction.
        await expect(probe(observer, target)).rejects.toMatchObject({ code: '55P03' });
      }
      const controls: RowTarget[] = [
        { name: 'commerce_carts', id: other.cartId },
        { name: 'commerce_cart_items', id: disjoint.cartItem.id },
        { name: 'commerce_orders', id: other.orderId },
        { name: 'commerce_order_items', id: disjoint.orderLine.id },
        { name: 'commerce_attempt_reservations', id: other.reservationId },
        { name: 'commerce_settlement_attempts', id: other.attemptId },
      ];
      for (const target of controls) {
        await expect(probe(observer, target)).resolves.toStrictEqual([{ id: target.id }]);
      }
      await holder.commitTransaction();
      for (const target of exact) {
        await expect(probe(observer, target)).resolves.toStrictEqual([{ id: target.id }]);
      }
    });
  });

  it('BCM001-P3-04/06 chooses one durable terminal outcome under actual contention in the accepted lock order', async () => {
    const pair = await publishPair(database);
    const graph = await seedGraph(database, [pair]);
    async function lockTerminal(manager: EntityManager): Promise<void> {
      const { receipts, orders, orderItems, funding, reservations, attempts } =
        repositories(manager);
      await expect(receipts.findLocked({ receiptId: graph.receipt.id })).resolves.toMatchObject({
        id: graph.receipt.id,
        state: 'COMPLETED',
      });
      await expect(
        TypeOrmCatalogCommerceSnapshotFactory.withManager(
          manager,
        ).historicalOrderSnapshots.lockImmutableOrderSnapshots({
          orderItems: [pair],
        }),
      ).resolves.toStrictEqual({ kind: 'LOCKED', snapshots: [pair] });
      await expect(orders.findLocked({ orderId: graph.orderId })).resolves.toMatchObject({
        id: graph.orderId,
      });
      const [item] = await orderItems.listLocked({ orderId: graph.orderId });
      expect(item).toMatchObject(pair);
      await expect(
        funding.findLocked({ actorId: graph.account.actorId, currencyCode: 'USD' }),
      ).resolves.toMatchObject({ id: graph.account.id });
      await expect(
        reservations.findLocked({ reservationId: graph.reservationId }),
      ).resolves.toMatchObject({ id: graph.reservationId });
      await expect(attempts.findLocked({ attemptId: graph.attemptId })).resolves.toMatchObject({
        id: graph.attemptId,
      });
    }
    async function transition(manager: EntityManager, dest: SettlementState): Promise<unknown[]> {
      const input = {
        fromState: 'RESERVED',
        toState: dest,
        at: terminalAt,
        expectedVersion: 1,
      } as const;
      const { orders, reservations, attempts } = repositories(manager);
      return [
        await orders.transition({ ...input, orderId: graph.orderId }),
        await reservations.transition({ ...input, reservationId: graph.reservationId }),
        await attempts.transition({ ...input, attemptId: graph.attemptId }),
      ];
    }
    await withTransactions(async (connections) => {
      const { holder, contender, observer } = connections;
      await lockTerminal(holder.manager);
      const waiting = connections.trackContender(
        (async () => {
          await lockTerminal(contender.manager);
          return transition(contender.manager, 'RELEASED');
        })(),
      );
      await waitOn(connections, /commerce_receipts[\s\S]*for update/i);
      const { funding } = repositories(holder.manager);
      await expect(
        funding.moveHeldToCaptured({
          accountId: graph.account.id,
          reservationId: graph.reservationId,
          amount: graph.amount,
          expectedVersion: graph.account.version,
        }),
      ).resolves.toMatchObject({
        kind: 'MOVED',
        account: { heldMinorUnits: 0, capturedMinorUnits: 20, version: 2 },
      });
      const winner = await transition(holder.manager, 'CAPTURED');
      const changed = {
        state: 'CAPTURED',
        capturedAt: terminalAt,
        releasedAt: null,
        expiredAt: null,
        version: 2,
      };
      expect(winner).toStrictEqual([
        {
          kind: 'TRANSITIONED',
          order: { ...orderRecord(graph), status: 'CAPTURED', updatedAt: terminalAt, version: 2 },
        },
        { kind: 'TRANSITIONED', reservation: { ...reservationRecord(graph), ...changed } },
        { kind: 'TRANSITIONED', attempt: { ...attemptRecord(graph), ...changed } },
      ]);
      await holder.commitTransaction();
      await expect(waiting).resolves.toStrictEqual([
        { kind: 'ILLEGAL_STATE' },
        { kind: 'ILLEGAL_STATE' },
        { kind: 'ILLEGAL_STATE' },
      ]);
      await contender.commitTransaction();
      await expect(database.buckets(observer.manager, graph.account.id)).resolves.toStrictEqual([
        { initial: 100, available: 80, held: 0, captured: 20, version: 2 },
      ]);
      for (const [name, id] of [
        ['commerce_orders', graph.orderId],
        ['commerce_attempt_reservations', graph.reservationId],
        ['commerce_settlement_attempts', graph.attemptId],
      ] as const) {
        const durable =
          name === 'commerce_orders'
            ? { status: 'CAPTURED', updated_at: new Date(terminalAt), version: 2 }
            : {
                state: 'CAPTURED',
                captured_at: new Date(terminalAt),
                released_at: null,
                expired_at: null,
                version: 2,
              };
        await expect(rawRow(observer.manager, database, name, id)).resolves.toMatchObject([
          durable,
        ]);
      }
    });
  });

  it('BCM001-P3-05 routing and selection finish on a different connection while relevant write locks remain held', async () => {
    const pair = await publishPair(database);
    const cutoff = '2026-11-04T12:34:56.789Z';
    const graph = await seedGraph(database, [pair], cutoff);
    const targets: RowTarget[] = [
      { name: 'commerce_orders', id: graph.orderId },
      { name: 'commerce_settlement_attempts', id: graph.attemptId },
      { name: 'commerce_attempt_reservations', id: graph.reservationId },
      { name: 'commerce_funding_accounts', id: graph.account.id },
      { name: 'commerce_receipts', id: graph.receipt.id },
    ];
    await withTransactions(async ({ holder, contender, observer }) => {
      for (const target of targets) {
        await expect(probe(holder, target)).resolves.toStrictEqual([{ id: target.id }]);
      }
      const lines = await holder.manager.query<{ id: string }[]>(
        `SELECT id FROM ${table(database, 'commerce_order_items')} WHERE order_id = $1 FOR UPDATE`,
        [graph.orderId],
      );
      const [line] = lines;
      if (lines.length !== 1 || !line) throw new Error('Expected one locked OrderItem.');
      const allTargets = [...targets, { name: 'commerce_order_items', id: line.id } as const];
      const before = new Map<string, unknown>();
      for (const { name, id } of allTargets) {
        before.set(id, await rawRow(observer.manager, database, name, id));
      }
      await contender.query("SET LOCAL lock_timeout = '600ms'");
      const { orders, reservations } = repositories(contender.manager);
      const ids = {
        orderId: graph.orderId,
        actorId: graph.account.actorId,
        accountId: graph.account.id,
        attemptId: graph.attemptId,
        reservationId: graph.reservationId,
        originReceiptId: graph.receipt.id,
      };
      // The spy calls through to the real runner and counts each complete projection.
      const query = jest.spyOn(contender, 'query');
      try {
        await expect(
          orders.readActorScopedTerminalRouting({
            orderId: graph.orderId,
            actorId: graph.account.actorId,
          }),
        ).resolves.toStrictEqual({ ...ids, immutableOrderItems: [pair] });
        expect(query).toHaveBeenCalledTimes(1);
        query.mockClear();
        await expect(
          reservations.selectExpiryCandidates({ selectionBefore: cutoff, limit: 1 }),
        ).resolves.toStrictEqual([
          {
            ...ids,
            reservationState: 'RESERVED',
            attemptState: 'RESERVED',
            expiresAt: cutoff,
            orderItems: [pair],
          },
        ]);
        expect(query).toHaveBeenCalledTimes(1);
      } finally {
        query.mockRestore();
      }
      for (const target of allTargets)
        await expect(probe(observer, target)).rejects.toMatchObject({ code: '55P03' });
      await contender.commitTransaction();
      await holder.commitTransaction();
      for (const { name, id } of allTargets) {
        await expect(rawRow(observer.manager, database, name, id)).resolves.toStrictEqual(
          before.get(id),
        );
      }
    });
  });

  it.each([false, true])(
    'BCM001-P3-06 reaches successful writes across every participant before owner completion, commit=%s',
    async (commit) => {
      const pair = await publishPair(database);
      const existingPair = await publishPair(database, 0);
      const graph = await newGraph(database, 100, 0);
      const originalMembership = existingPair.courseId;
      await database.source.transaction(async (manager) => {
        const { carts, cartItems } = repositories(manager);
        await carts.lockCurrent({ actorId: graph.account.actorId });
        await expect(
          cartItems.add({ cartId: graph.cartId, courseId: originalMembership }),
        ).resolves.toMatchObject({ kind: 'ADDED' });
      });
      const sentinel = new Error('Deliberate failure after all successful Commerce writes.');
      const purchase = orderRecord(graph);
      const line = orderItem(purchase.id, pair, 0, 20);
      const originalLine = orderItem(purchase.id, existingPair, 1, 0);
      const attempt = attemptRecord(graph);
      const reservation = reservationRecord(graph);
      await database.withFreshObserver(async (observer) => {
        const targets: RowTarget[] = [
          { name: 'commerce_receipts', id: graph.receipt.id },
          { name: 'commerce_orders', id: purchase.id },
          { name: 'commerce_order_items', id: line.id },
          { name: 'commerce_order_items', id: originalLine.id },
          { name: 'commerce_settlement_attempts', id: attempt.id },
          { name: 'commerce_attempt_reservations', id: reservation.id },
        ];
        const originalCart = await rawRow(
          observer.manager,
          database,
          'commerce_carts',
          graph.cartId,
        );
        const originalAccount = await rawRow(
          observer.manager,
          database,
          'commerce_funding_accounts',
          graph.account.id,
        );
        const originalItems = await itemsForCart(observer.manager, graph.cartId);
        expect(originalItems).toHaveLength(1);
        expect(originalCart).toMatchObject([{ version: 1 }]);
        expect(originalAccount).toMatchObject([
          { available_minor_units: 100, held_minor_units: 0, version: 1 },
        ]);
        const task = database.source.transaction('READ COMMITTED', async (manager) => {
          const [connection] = await manager.query<{ pid: number }[]>(
            'SELECT pg_backend_pid() AS pid',
          );
          expect(connection?.pid).not.toBe(await backendPid(observer));
          const {
            receipts,
            carts,
            cartItems,
            orders,
            orderItems,
            funding,
            attempts,
            reservations,
          } = repositories(manager);
          await admitReceipt(manager, graph.receipt);
          const cart = await carts.lockCurrent({ actorId: graph.account.actorId });
          if (cart === null) throw new Error('Expected seeded current Cart.');
          const added = await cartItems.add({ cartId: cart.id, courseId: pair.courseId });
          if (added.kind !== 'ADDED')
            throw new Error('Expected successful in-transaction CartItem insert.');
          await expect(
            rawRow(manager, database, 'commerce_cart_items', added.item.id),
          ).resolves.toMatchObject([{ cart_id: cart.id, course_id: pair.courseId }]);
          const membership = await cartItems.listLocked({ cartId: cart.id });
          expect(membership.map((item) => item.courseId)).toEqual(
            expect.arrayContaining([pair.courseId, originalMembership]),
          );
          expect(membership).toHaveLength(2);
          for (const itemPair of [pair, existingPair].sort((left, right) =>
            left.courseId.localeCompare(right.courseId),
          )) {
            await lockPurchasablePair(manager, graph.account.actorId, itemPair);
          }
          await expect(orders.create({ order: purchase })).resolves.toStrictEqual({
            kind: 'CREATED',
            order: purchase,
          });
          await expect(orderItems.insert({ item: line })).resolves.toStrictEqual({
            kind: 'INSERTED',
            item: line,
          });
          await expect(orderItems.insert({ item: originalLine })).resolves.toStrictEqual({
            kind: 'INSERTED',
            item: originalLine,
          });
          await expect(
            funding.findLocked({ actorId: graph.account.actorId, currencyCode: 'USD' }),
          ).resolves.toStrictEqual(graph.account);
          await expect(attempts.create({ attempt })).resolves.toStrictEqual({
            kind: 'CREATED',
            attempt,
          });
          await expect(reservations.create({ reservation })).resolves.toStrictEqual({
            kind: 'CREATED',
            reservation,
          });
          await expect(
            funding.moveAvailableToHeld({
              accountId: graph.account.id,
              reservationId: reservation.id,
              amount: graph.amount,
              expectedVersion: graph.account.version,
            }),
          ).resolves.toMatchObject({
            kind: 'MOVED',
            account: { availableMinorUnits: 80, heldMinorUnits: 20, version: 2 },
          });
          const payload = reserveSuccess(graph);
          await completeReceipt(manager, graph.receipt, {
            ...payload,
            items: [line, originalLine].map((item) => ({
              courseId: item.courseId,
              courseRevisionId: item.courseRevisionId,
              quantity: item.quantity,
              unitPriceMinorUnits: item.unitPriceMinorUnits,
              lineTotalMinorUnits: item.lineTotalMinorUnits,
              currencyCode: item.currencyCode,
            })),
          });
          const clear = await carts.clear({ cartId: cart.id, expectedVersion: cart.version });
          if (clear.kind !== 'CLEARED') throw new Error('Expected transactional Cart clear.');
          expect(clear.cart).toMatchObject({ id: cart.id, actorId: cart.actorId, version: 2 });
          await expect(carts.lockCurrent({ actorId: cart.actorId })).resolves.toStrictEqual(
            clear.cart,
          );
          await expect(itemsForCart(manager, cart.id)).resolves.toStrictEqual([]);
          await expect(database.buckets(manager, graph.account.id)).resolves.toStrictEqual([
            { initial: 100, available: 80, held: 20, captured: 0, version: 2 },
          ]);
          await expect(orders.findLocked({ orderId: purchase.id })).resolves.toStrictEqual(
            purchase,
          );
          await expect(orderItems.listLocked({ orderId: purchase.id })).resolves.toStrictEqual([
            line,
            originalLine,
          ]);
          await expect(
            reservations.findLocked({ reservationId: reservation.id }),
          ).resolves.toStrictEqual(reservation);
          await expect(attempts.findLocked({ attemptId: attempt.id })).resolves.toStrictEqual(
            attempt,
          );
          await expect(receipts.findLocked({ receiptId: graph.receipt.id })).resolves.toMatchObject(
            {
              id: graph.receipt.id,
              state: 'COMPLETED',
              version: graph.receipt.version + 1,
              frozenPayload: {
                orderId: purchase.id,
                reservation: { reservationId: reservation.id, expiresAt },
                items: [expect.objectContaining(pair), expect.objectContaining(existingPair)],
              },
            },
          );
          if (!commit) throw sentinel;
          return clear.cart;
        });
        if (commit) {
          const cleared = await task;
          await assertCommitted(observer.manager, graph, [pair, existingPair], cleared, targets);
        } else {
          await expect(task).rejects.toBe(sentinel);
          await expect(
            rawRow(observer.manager, database, 'commerce_carts', graph.cartId),
          ).resolves.toStrictEqual(originalCart);
          await expect(
            rawRow(observer.manager, database, 'commerce_funding_accounts', graph.account.id),
          ).resolves.toStrictEqual(originalAccount);
          await expect(itemsForCart(observer.manager, graph.cartId)).resolves.toStrictEqual(
            originalItems,
          );
          for (const { name, id } of targets)
            await expect(rawRow(observer.manager, database, name, id)).resolves.toStrictEqual([]);
        }
      });
    },
  );

  function itemsForCart(manager: EntityManager, cartId: string): Promise<readonly unknown[]> {
    return manager.query(
      `SELECT * FROM ${table(database, 'commerce_cart_items')} WHERE cart_id = $1 ORDER BY id`,
      [cartId],
    );
  }

  async function assertCommitted(
    manager: EntityManager,
    graph: PurchaseGraph,
    pairs: readonly ItemPair[],
    cart: Cart,
    targets: readonly RowTarget[],
  ): Promise<void> {
    await expect(rawRow(manager, database, 'commerce_carts', graph.cartId)).resolves.toStrictEqual([
      {
        id: cart.id,
        actor_id: cart.actorId,
        created_at: new Date(cart.createdAt),
        updated_at: new Date(cart.updatedAt),
        version: 2,
      },
    ]);
    await expect(itemsForCart(manager, graph.cartId)).resolves.toStrictEqual([]);
    await expect(database.buckets(manager, graph.account.id)).resolves.toStrictEqual([
      { initial: 100, available: 80, held: 20, captured: 0, version: 2 },
    ]);
    for (const { name, id } of targets)
      await expect(rawRow(manager, database, name, id)).resolves.toMatchObject([{ id }]);
    const { orders } = repositories(manager);
    await expect(
      orders.readActorScopedTerminalRouting({
        orderId: graph.orderId,
        actorId: graph.account.actorId,
      }),
    ).resolves.toStrictEqual({
      orderId: graph.orderId,
      actorId: graph.account.actorId,
      accountId: graph.account.id,
      attemptId: graph.attemptId,
      reservationId: graph.reservationId,
      originReceiptId: graph.receipt.id,
      immutableOrderItems: pairs,
    });
    await expect(
      rawRow(manager, database, 'commerce_receipts', graph.receipt.id),
    ).resolves.toMatchObject([{ state: 'COMPLETED', version: graph.receipt.version + 1 }]);
  }
});
