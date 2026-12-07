import { randomUUID } from 'node:crypto';

import { EntityManager } from 'typeorm';

import {
  FrozenReceiptPayload,
  FrozenReserveSuccess,
} from '../../src/modules/commerce/domain/commerce-receipt.types';
import { FundingAccountPersistenceMapper } from '../../src/modules/commerce/infrastructure/persistence/mappers/funding-account.persistence-mapper';
import { TypeOrmFundingAccountRepository } from '../../src/modules/commerce/infrastructure/persistence/repositories/typeorm-funding-account.repository';
import { backendPid } from '../fixtures/catalog-publication-lock.fixture';
import {
  AccountSeed,
  accountSeed,
  admitReceipt,
  completedAt,
  completeReceipt,
  expiresAt,
  FundingLedgerFixture,
  pendingReceipt,
  PurchaseGraph,
  purchaseGraph,
  receiptRepository,
  reserveSuccess,
} from './commerce-funding-ledger.fixture';

type HeldMove = 'moveHeldToCaptured' | 'moveHeldToAvailable';
type TerminalState = 'CAPTURED' | 'EXPIRED';

interface MoveInput {
  readonly accountId: string;
  readonly reservationId: string;
  readonly amount: number;
  readonly expectedVersion: number;
}

interface BlockerObservation {
  readonly blocked: boolean;
}

const heldMoves: readonly HeldMove[] = ['moveHeldToCaptured', 'moveHeldToAvailable'];

const rejectReserve = [
  { kind: 'ACCOUNT_MISSING' },
  { kind: 'INSUFFICIENT_AVAILABLE' },
  { kind: 'VERSION_MISMATCH' },
  { kind: 'INVARIANT_CORRUPT' },
];
const rejectHeld = [
  { kind: 'ACCOUNT_MISSING' },
  { kind: 'HELD_AMOUNT_MISMATCH' },
  { kind: 'VERSION_MISMATCH' },
  { kind: 'INVARIANT_CORRUPT' },
];

function repository(manager: EntityManager): TypeOrmFundingAccountRepository {
  return new TypeOrmFundingAccountRepository(manager, new FundingAccountPersistenceMapper());
}

function moveInput(graph: PurchaseGraph, expectedVersion = graph.account.version): MoveInput {
  return {
    accountId: graph.account.id,
    reservationId: graph.reservationId,
    amount: graph.amount,
    expectedVersion,
  };
}

describe('Commerce funding account repository on migrated PostgreSQL', () => {
  let database: FundingLedgerFixture;

  beforeAll(async () => {
    database = await FundingLedgerFixture.start();
  });

  afterAll(async () => {
    await database?.stop();
  });

  async function newPurchase(
    available: number,
    held: number,
    amount: number,
    version = 1,
  ): Promise<PurchaseGraph> {
    const account = { ...accountSeed(available, held), version };
    await database.insertAccount(database.source.manager, account);
    return purchaseGraph(account, await database.seedCart(account.actorId), amount);
  }

  async function findLocked(manager: EntityManager, account: AccountSeed): Promise<AccountSeed> {
    const found = await repository(manager).findLocked({
      actorId: account.actorId,
      currencyCode: account.currencyCode,
    });
    if (found === null) throw new Error('Expected the seeded account to be locked.');
    expect(found.id).toBe(account.id);
    return found;
  }

  async function prepareReserve(manager: EntityManager, graph: PurchaseGraph): Promise<MoveInput> {
    await admitReceipt(manager, graph.receipt);
    await database.insertOrderAndAttempt(manager, graph);
    const locked = await findLocked(manager, graph.account);
    await database.insertReservation(manager, graph);
    return moveInput(graph, locked.version);
  }

  async function makeHistory(graph: PurchaseGraph, payload: FrozenReceiptPayload): Promise<void> {
    await database.source.transaction(async (manager) => {
      await prepareReserve(manager, graph);
      await completeReceipt(manager, graph.receipt, payload);
    });
  }

  async function lockHistoricalPurchase(
    manager: EntityManager,
    graph: PurchaseGraph,
  ): Promise<MoveInput> {
    await expect(
      receiptRepository(manager).findLocked({ receiptId: graph.receipt.id }),
    ).resolves.toMatchObject({
      id: graph.receipt.id,
      state: 'COMPLETED',
    });
    await database.lockOrder(manager, graph);
    const locked = await findLocked(manager, graph.account);
    return moveInput(graph, locked.version);
  }

  async function terminalTransition(
    manager: EntityManager,
    graph: PurchaseGraph,
    terminal: TerminalState,
  ): Promise<void> {
    // The synthetic caller owns state changes. It needs no new terminal receipt for expiry.
    const timestamp = terminal === 'CAPTURED' ? completedAt : expiresAt;
    for (const tableName of [
      'commerce_attempt_reservations',
      'commerce_settlement_attempts',
    ] as const) {
      const id =
        tableName === 'commerce_attempt_reservations' ? graph.reservationId : graph.attemptId;
      await manager.query(
        `UPDATE ${database.table(tableName)}
         SET state = $1, captured_at = CASE WHEN $1 = 'CAPTURED' THEN $2::timestamptz END,
           expired_at = CASE WHEN $1 = 'EXPIRED' THEN $2::timestamptz END, version = version + 1
         WHERE id = $3`,
        [terminal, timestamp, id],
      );
    }
    await manager.query(
      `UPDATE ${database.table('commerce_orders')} SET status = $1, updated_at = $2, version = version + 1 WHERE id = $3`,
      [terminal, timestamp, graph.orderId],
    );
  }

  async function expectFrozenOrigin(
    manager: EntityManager,
    graph: PurchaseGraph,
    payload: FrozenReceiptPayload,
  ): Promise<void> {
    const actual: unknown = await manager.query(
      `SELECT actor_id, operation, state, version, frozen_payload_json::jsonb AS payload
       FROM ${database.table('commerce_receipts')} WHERE id = $1`,
      [graph.receipt.id],
    );
    expect(actual).toStrictEqual([
      {
        actor_id: graph.receipt.actorId,
        operation: graph.receipt.operation,
        state: 'COMPLETED',
        version: graph.receipt.version + 1,
        payload,
      },
    ]);
  }

  async function expectGraphMissing(manager: EntityManager, graph: PurchaseGraph): Promise<void> {
    await expect(
      database.presence(manager, 'commerce_orders', graph.orderId),
    ).resolves.toStrictEqual([]);
    await expect(
      database.presence(manager, 'commerce_settlement_attempts', graph.attemptId),
    ).resolves.toStrictEqual([]);
    await expect(
      database.presence(manager, 'commerce_attempt_reservations', graph.reservationId),
    ).resolves.toStrictEqual([]);
    await expect(
      database.presence(manager, 'commerce_receipts', graph.receipt.id),
    ).resolves.toStrictEqual([]);
  }

  it('creates and maps the full record, returns only the targeted duplicate, and scopes locked lookup', async () => {
    const account = accountSeed(100, 20, 30);
    const otherCurrency = { ...account, id: randomUUID(), currencyCode: 'EUR' };
    await database.source.transaction(async (manager) => {
      const repo = repository(manager);
      await expect(repo.create({ account })).resolves.toStrictEqual({ kind: 'CREATED', account });
      await expect(repo.create({ account: otherCurrency })).resolves.toStrictEqual({
        kind: 'CREATED',
        account: otherCurrency,
      });
      await expect(
        repo.create({
          account: {
            ...account,
            id: randomUUID(),
            availableMinorUnits: 90,
            initialMinorUnits: 140,
          },
        }),
      ).resolves.toStrictEqual({ kind: 'DUPLICATE' });
    });
    await database.source.transaction(async (manager) => {
      const repo = repository(manager);
      await expect(findLocked(manager, account)).resolves.toStrictEqual(account);
      await expect(findLocked(manager, otherCurrency)).resolves.toStrictEqual(otherCurrency);
      await expect(
        repo.findLocked({ actorId: account.actorId, currencyCode: 'GBP' }),
      ).resolves.toBeNull();
      await expect(
        repo.findLocked({ actorId: randomUUID(), currencyCode: account.currencyCode }),
      ).resolves.toBeNull();
    });
    await expect(
      database.source.transaction(async (manager) => {
        await repository(manager).create({ account: { ...account, actorId: randomUUID() } });
      }),
    ).rejects.toThrow();
  });

  it.each([
    {
      move: 'moveHeldToCaptured',
      terminal: 'CAPTURED',
      amount: 350,
      finalAvailable: 650,
      captured: 350,
    },
    {
      move: 'moveHeldToAvailable',
      terminal: 'EXPIRED',
      amount: 350,
      finalAvailable: 1000,
      captured: 0,
    },
    {
      move: 'moveHeldToAvailable',
      terminal: 'EXPIRED',
      amount: 0,
      finalAvailable: 1000,
      captured: 0,
    },
  ] as const)(
    'moves $amount from available then processes historical origin-only $move',
    async ({ move, terminal, amount, finalAvailable, captured }) => {
      const graph = await newPurchase(1000, 0, amount);
      const payload = reserveSuccess(graph);
      await database.source.transaction(async (manager) => {
        const input = await prepareReserve(manager, graph);
        await expect(repository(manager).moveAvailableToHeld(input)).resolves.toMatchObject({
          kind: 'MOVED',
          account: {
            id: graph.account.id,
            initialMinorUnits: 1000,
            availableMinorUnits: 1000 - amount,
            heldMinorUnits: amount,
            capturedMinorUnits: 0,
          },
        });
        await completeReceipt(manager, graph.receipt, payload);
      });
      await database.source.transaction(async (manager) => {
        const input = await lockHistoricalPurchase(manager, graph);
        await expect(repository(manager)[move](input)).resolves.toMatchObject({
          kind: 'MOVED',
          account: {
            id: graph.account.id,
            initialMinorUnits: 1000,
            availableMinorUnits: finalAvailable,
            heldMinorUnits: 0,
            capturedMinorUnits: captured,
          },
        });
        await terminalTransition(manager, graph, terminal);
      });
      await database.withFreshObserver(async ({ manager }) => {
        await expect(database.buckets(manager, graph.account.id)).resolves.toStrictEqual([
          {
            initial: 1000,
            available: finalAvailable,
            held: 0,
            captured,
            version: expect.any(Number),
          },
        ]);
        await expectFrozenOrigin(manager, graph, payload);
        const reservationState: unknown = await manager.query(
          `SELECT state FROM ${database.table('commerce_attempt_reservations')} WHERE id = $1`,
          [graph.reservationId],
        );
        expect(reservationState).toStrictEqual([{ state: terminal }]);
      });
    },
  );

  it('distinguishes reserve account absence and stale version on an otherwise valid pending purchase', async () => {
    const graph = await newPurchase(1000, 0, 200, 2);
    const failure = new Error('Discard the fresh graph after the expected failures.');
    const initial = await database.buckets(database.source.manager, graph.account.id);
    await expect(
      database.source.transaction(async (manager) => {
        const input = await prepareReserve(manager, graph);
        const repo = repository(manager);
        await expect(
          repo.moveAvailableToHeld({ ...input, accountId: randomUUID() }),
        ).resolves.toStrictEqual({ kind: 'ACCOUNT_MISSING' });
        await expect(
          repo.moveAvailableToHeld({ ...input, expectedVersion: input.expectedVersion - 1 }),
        ).resolves.toStrictEqual({ kind: 'VERSION_MISMATCH' });
        await expect(database.buckets(manager, graph.account.id)).resolves.toStrictEqual(initial);
        throw failure;
      }),
    ).rejects.toBe(failure);
    await database.withFreshObserver(async ({ manager }) => {
      await expect(database.buckets(manager, graph.account.id)).resolves.toStrictEqual(initial);
      await expectGraphMissing(manager, graph);
    });
  });

  it.each(heldMoves)(
    '%s distinguishes absent account, stale version and insufficient held funds',
    async (move) => {
      const valid = await newPurchase(700, 300, 200, 2);
      const short = await newPurchase(900, 100, 200);
      await makeHistory(valid, reserveSuccess(valid));
      await makeHistory(short, reserveSuccess(short));
      const read = database.source.manager;
      const validBefore = await database.buckets(read, valid.account.id);
      const shortBefore = await database.buckets(read, short.account.id);
      await database.source.transaction(async (manager) => {
        const input = await lockHistoricalPurchase(manager, valid);
        const repo = repository(manager);
        await expect(repo[move]({ ...input, accountId: randomUUID() })).resolves.toStrictEqual({
          kind: 'ACCOUNT_MISSING',
        });
        await expect(
          repo[move]({ ...input, expectedVersion: input.expectedVersion - 1 }),
        ).resolves.toStrictEqual({ kind: 'VERSION_MISMATCH' });
      });
      await database.source.transaction(async (manager) => {
        const input = await lockHistoricalPurchase(manager, short);
        await expect(repository(manager)[move](input)).resolves.toStrictEqual({
          kind: 'HELD_AMOUNT_MISMATCH',
        });
      });
      await database.withFreshObserver(async ({ manager }) => {
        await expect(database.buckets(manager, valid.account.id)).resolves.toStrictEqual(
          validBefore,
        );
        await expect(database.buckets(manager, short.account.id)).resolves.toStrictEqual(
          shortBefore,
        );
      });
    },
  );

  it('fails closed for wrong reserve graph and pending origin without changing either account', async () => {
    const graph = await newPurchase(1000, 0, 200);
    const secondAccount = {
      ...accountSeed(1000),
      actorId: graph.account.actorId,
      currencyCode: 'EUR',
    };
    await database.insertAccount(database.source.manager, secondAccount);
    const failure = new Error('Discard the malformed caller graph.');
    const initial = await database.buckets(database.source.manager, graph.account.id);
    const other = await database.buckets(database.source.manager, secondAccount.id);
    await expect(
      database.source.transaction(async (manager) => {
        const input = await prepareReserve(manager, graph);
        const repo = repository(manager);
        expect(rejectReserve).toContainEqual(
          await repo.moveAvailableToHeld({ ...input, reservationId: randomUUID() }),
        );
        expect(rejectReserve).toContainEqual(
          await repo.moveAvailableToHeld({ ...input, amount: 199 }),
        );
        expect(rejectReserve).toContainEqual(
          await repo.moveAvailableToHeld({ ...input, accountId: secondAccount.id }),
        );

        const order = database.table('commerce_orders');
        for (const [column, invalid, original] of [
          ['actor_id', randomUUID(), graph.account.actorId],
          ['currency_code', 'EUR', graph.account.currencyCode],
          ['total_minor_units', 199, graph.amount],
        ] as const) {
          await manager.query(`UPDATE ${order} SET ${column} = $1 WHERE id = $2`, [
            invalid,
            graph.orderId,
          ]);
          expect(rejectReserve).toContainEqual(await repo.moveAvailableToHeld(input));
          await manager.query(`UPDATE ${order} SET ${column} = $1 WHERE id = $2`, [
            original,
            graph.orderId,
          ]);
        }

        const wrongActor = pendingReceipt(randomUUID(), 'RESERVE');
        const wrongOperation = pendingReceipt(graph.account.actorId, 'CAPTURE');
        for (const receipt of [wrongActor, wrongOperation]) {
          await admitReceipt(manager, receipt);
          const mismatched = {
            ...purchaseGraph(graph.account, graph.cartId, graph.amount),
            receipt,
          };
          await database.insertOrderAndAttempt(manager, mismatched);
          await database.insertReservation(manager, mismatched);
          expect(rejectReserve).toContainEqual(
            await repo.moveAvailableToHeld(moveInput(mismatched, input.expectedVersion)),
          );
        }
        await expect(database.buckets(manager, graph.account.id)).resolves.toStrictEqual(initial);
        await expect(database.buckets(manager, secondAccount.id)).resolves.toStrictEqual(other);
        throw failure;
      }),
    ).rejects.toBe(failure);
    await database.withFreshObserver(async ({ manager }) => {
      await expect(database.buckets(manager, graph.account.id)).resolves.toStrictEqual(initial);
      await expect(database.buckets(manager, secondAccount.id)).resolves.toStrictEqual(other);
    });
  });

  it('reports a corrupt account timestamp without moving buckets in a valid reserve graph', async () => {
    const graph = await newPurchase(1000, 0, 200);
    const initial = await database.buckets(database.source.manager, graph.account.id);
    const failure = new Error('Discard the intentional account corruption.');
    await expect(
      database.source.transaction(async (manager) => {
        const input = await prepareReserve(manager, graph);
        await manager.query(
          `UPDATE ${database.table('commerce_funding_accounts')} SET updated_at = 'infinity' WHERE id = $1`,
          [graph.account.id],
        );
        await expect(repository(manager).moveAvailableToHeld(input)).resolves.toStrictEqual({
          kind: 'INVARIANT_CORRUPT',
        });
        await expect(database.buckets(manager, graph.account.id)).resolves.toStrictEqual(initial);
        throw failure;
      }),
    ).rejects.toBe(failure);
    await database.withFreshObserver(async ({ manager }) => {
      await expect(database.buckets(manager, graph.account.id)).resolves.toStrictEqual(initial);
      await expectGraphMissing(manager, graph);
    });
  });

  describe.each(heldMoves)('%s historical binding', (move) => {
    it.each([
      'problem',
      'different purchase',
      'different reservation',
      'different attempt',
      'different account',
    ] as const)(
      'rejects the exact origin with a %s payload while the real held amount is sufficient',
      async (invalidHistory) => {
        const graph = await newPurchase(500, 500, 200);
        const matching = reserveSuccess(graph);
        const other = purchaseGraph(graph.account, graph.cartId, graph.amount);
        const otherSuccess = reserveSuccess(other);
        if (invalidHistory === 'different purchase') await makeHistory(other, otherSuccess);
        const wrongReservation = { ...matching.reservation, reservationId: other.reservationId };
        const wrongAttempt = { ...matching.reservation, attemptId: other.attemptId };
        const wrongAccount = { ...matching.reservation, accountId: randomUUID() };
        const histories: Record<typeof invalidHistory, FrozenReceiptPayload> = {
          problem: { kind: 'RESERVE_PROBLEM', status: 409, code: 'insufficient_funds' },
          'different purchase': otherSuccess,
          'different reservation': { ...matching, reservation: wrongReservation },
          'different attempt': { ...matching, reservation: wrongAttempt },
          'different account': { ...matching, reservation: wrongAccount },
        };
        const payload = histories[invalidHistory];
        await makeHistory(graph, payload);
        const initial = await database.buckets(database.source.manager, graph.account.id);
        await database.source.transaction(async (manager) => {
          const input = await lockHistoricalPurchase(manager, graph);
          expect(rejectHeld).toContainEqual(await repository(manager)[move](input));
        });
        await database.withFreshObserver(async ({ manager }) => {
          await expect(database.buckets(manager, graph.account.id)).resolves.toStrictEqual(initial);
          await expectFrozenOrigin(manager, graph, payload);
        });
      },
    );

    it('reports corrupt persisted receipt JSON without moving buckets or rewriting that receipt', async () => {
      const graph = await newPurchase(700, 300, 200);
      await makeHistory(graph, reserveSuccess(graph));
      const initial = await database.buckets(database.source.manager, graph.account.id);
      const origin = database.table('commerce_receipts');
      const malformed = '{"kind":';
      await database.source.query(`UPDATE ${origin} SET frozen_payload_json = $1 WHERE id = $2`, [
        malformed,
        graph.receipt.id,
      ]);
      await database.source.transaction(async (manager) => {
        // Lock the corrupt row without decoding it in the fixture, so the movement reaches its own codec.
        await expect(
          manager.query(`SELECT id FROM ${origin} WHERE id = $1 FOR UPDATE`, [graph.receipt.id]),
        ).resolves.toStrictEqual([{ id: graph.receipt.id }]);
        await database.lockOrder(manager, graph);
        const locked = await findLocked(manager, graph.account);
        await expect(
          repository(manager)[move](moveInput(graph, locked.version)),
        ).resolves.toStrictEqual({ kind: 'INVARIANT_CORRUPT' });
      });
      await database.withFreshObserver(async ({ manager }) => {
        await expect(database.buckets(manager, graph.account.id)).resolves.toStrictEqual(initial);
        await expect(
          manager.query(`SELECT frozen_payload_json FROM ${origin} WHERE id = $1`, [
            graph.receipt.id,
          ]),
        ).resolves.toStrictEqual([{ frozen_payload_json: malformed }]);
      });
    });

    it('rejects missing, wrong amount and terminal reservations with sufficient unrelated holds', async () => {
      const graph = await newPurchase(500, 500, 200);
      const matching = reserveSuccess(graph);
      await makeHistory(graph, matching);
      const initial = await database.buckets(database.source.manager, graph.account.id);
      await database.source.transaction(async (manager) => {
        const input = await lockHistoricalPurchase(manager, graph);
        const repo = repository(manager);
        expect(rejectHeld).toContainEqual(
          await repo[move]({ ...input, reservationId: randomUUID() }),
        );
        expect(rejectHeld).toContainEqual(await repo[move]({ ...input, amount: 199 }));
        await terminalTransition(manager, graph, 'EXPIRED');
        expect(rejectHeld).toContainEqual(await repo[move](input));
      });
      await database.withFreshObserver(async ({ manager }) => {
        await expect(database.buckets(manager, graph.account.id)).resolves.toStrictEqual(initial);
        await expectFrozenOrigin(manager, graph, matching);
      });
    });
  });

  it('rolls back the funding change, new graph and completed P1 receipt after a caller fault', async () => {
    const graph = await newPurchase(1000, 0, 250);
    const payload = reserveSuccess(graph);
    const failure = new Error('Caller failed after successful movement and receipt completion.');
    const initial = await database.buckets(database.source.manager, graph.account.id);
    const writer = database.source.createQueryRunner();
    await writer.connect();
    try {
      await writer.startTransaction();
      const pid = await backendPid(writer);
      const input = await prepareReserve(writer.manager, graph);
      await expect(repository(writer.manager).moveAvailableToHeld(input)).resolves.toMatchObject({
        kind: 'MOVED',
      });
      await completeReceipt(writer.manager, graph.receipt, payload);
      await expect(database.buckets(writer.manager, graph.account.id)).resolves.toStrictEqual([
        { initial: 1000, available: 750, held: 250, captured: 0, version: expect.any(Number) },
      ]);
      await expectFrozenOrigin(writer.manager, graph, payload);

      // Inject the fault after every write has succeeded, then read through a separate backend.
      const finish = async (): Promise<void> => {
        try {
          throw failure;
        } catch (error) {
          await writer.rollbackTransaction();
          throw error;
        }
      };
      await expect(finish()).rejects.toBe(failure);
      await database.withFreshObserver(async (observer) => {
        expect(await backendPid(observer)).not.toBe(pid);
        await expect(database.buckets(observer.manager, graph.account.id)).resolves.toStrictEqual(
          initial,
        );
        await expectGraphMissing(observer.manager, graph);
        await expect(
          database.presence(observer.manager, 'commerce_carts', graph.cartId),
        ).resolves.toStrictEqual([{ id: graph.cartId }]);
      });
    } finally {
      if (writer.isTransactionActive) await writer.rollbackTransaction();
      await writer.release();
    }
  });

  async function expectAccountBlock(
    blockerPid: number,
    waiterPid: number,
    work: Promise<unknown>,
  ): Promise<void> {
    let finished = false;
    void work.then(
      () => {
        finished = true;
      },
      () => {
        finished = true;
      },
    );
    const deadline = Date.now() + 5000;
    while (!finished && Date.now() < deadline) {
      const rows = await database.source.query<BlockerObservation[]>(
        `SELECT $2::int = ANY(pg_blocking_pids(pid)) AS blocked FROM pg_catalog.pg_stat_activity
         WHERE datname = current_database() AND pid = $1 AND wait_event_type = 'Lock'
           AND query ILIKE '%commerce_funding_accounts%' AND query ILIKE '%FOR UPDATE%'`,
        [waiterPid, blockerPid],
      );
      if (rows.some(({ blocked }) => blocked)) return;
      // Only PostgreSQL's blocker graph advances this test. The delay bounds polling traffic.
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    if (finished) await work;
    throw new Error('Expected the second backend to wait on the first funding account lock.');
  }

  async function expectExactDurableGraph(
    manager: EntityManager,
    graph: PurchaseGraph,
    payload: FrozenReserveSuccess,
  ): Promise<void> {
    const rows: unknown = await manager.query(
      `SELECT o.id AS "orderId", o.cart_id AS "cartId", o.total_minor_units AS amount,
           a.id AS "attemptId", r.id AS "reservationId", r.held_minor_units AS held,
           r.account_id AS "accountId", r.origin_receipt_id AS "originReceiptId"
       FROM ${database.table('commerce_orders')} o
       JOIN ${database.table('commerce_settlement_attempts')} a ON a.order_id = o.id
       JOIN ${database.table('commerce_attempt_reservations')} r ON r.order_id = o.id AND r.attempt_id = a.id
       WHERE o.id = $1`,
      [graph.orderId],
    );
    expect(rows).toStrictEqual([
      {
        orderId: graph.orderId,
        cartId: graph.cartId,
        amount: graph.amount,
        held: graph.amount,
        attemptId: graph.attemptId,
        reservationId: graph.reservationId,
        accountId: graph.account.id,
        originReceiptId: graph.receipt.id,
      },
    ]);
    await expectFrozenOrigin(manager, graph, payload);
  }

  it.each([
    { amount: 700, secondOutcome: 'INSUFFICIENT_AVAILABLE', available: 300, held: 700, winners: 1 },
    { amount: 400, secondOutcome: 'MOVED', available: 200, held: 800, winners: 2 },
  ] as const)(
    'serializes $amount+$amount with $winners durable winner(s) using independently observed locked versions',
    async ({ amount, secondOutcome, available, held, winners }) => {
      const first = await newPurchase(1000, 0, amount);
      const second = purchaseGraph(first.account, first.cartId, amount);
      const firstPayload = reserveSuccess(first);
      const secondPayload = reserveSuccess(second);
      const owner = database.source.createQueryRunner();
      const waiter = database.source.createQueryRunner();
      let waiting: Promise<unknown> | undefined;
      try {
        await owner.connect();
        await waiter.connect();
        await owner.startTransaction();
        await waiter.startTransaction();
        const ownerPid = await backendPid(owner);
        const waiterPid = await backendPid(waiter);
        expect(waiterPid).not.toBe(ownerPid);

        const firstInput = await prepareReserve(owner.manager, first);
        const firstResult = await repository(owner.manager).moveAvailableToHeld(firstInput);
        if (firstResult.kind !== 'MOVED')
          throw new Error(`Expected first movement, received ${firstResult.kind}.`);
        expect(firstInput.expectedVersion).toBe(first.account.version);
        expect(firstResult.account.version).toBeGreaterThan(firstInput.expectedVersion);

        const secondWork = (async () => {
          const input = await prepareReserve(waiter.manager, second);
          const outcome = await repository(waiter.manager).moveAvailableToHeld(input);
          if (outcome.kind === 'MOVED') {
            await completeReceipt(waiter.manager, second.receipt, secondPayload);
            await waiter.commitTransaction();
          } else {
            await waiter.rollbackTransaction();
          }
          return { outcome, observedVersion: input.expectedVersion };
        })();
        waiting = secondWork;
        await expectAccountBlock(ownerPid, waiterPid, secondWork);
        await completeReceipt(owner.manager, first.receipt, firstPayload);
        await owner.commitTransaction();

        const observed = await secondWork;
        expect(observed.observedVersion).toBe(firstResult.account.version);
        if (secondOutcome === 'INSUFFICIENT_AVAILABLE') {
          expect(observed.outcome).toStrictEqual({ kind: 'INSUFFICIENT_AVAILABLE' });
        } else {
          expect(observed.outcome).toMatchObject({ kind: secondOutcome });
        }

        await database.withFreshObserver(async (observer) => {
          expect([ownerPid, waiterPid]).not.toContain(await backendPid(observer));
          await expect(database.buckets(observer.manager, first.account.id)).resolves.toStrictEqual(
            [{ initial: 1000, available, held, captured: 0, version: expect.any(Number) }],
          );
          await expect(
            database.presence(observer.manager, 'commerce_carts', first.cartId),
          ).resolves.toStrictEqual([{ id: first.cartId }]);
          await expectExactDurableGraph(observer.manager, first, firstPayload);
          if (winners === 1) await expectGraphMissing(observer.manager, second);
          else await expectExactDurableGraph(observer.manager, second, secondPayload);

          const census: unknown = await observer.query(
            `SELECT count(DISTINCT o.id)::int AS orders, count(DISTINCT a.id)::int AS attempts,
              count(DISTINCT r.id)::int AS reservations, count(DISTINCT p.id)::int AS receipts
             FROM ${database.table('commerce_orders')} o
             LEFT JOIN ${database.table('commerce_settlement_attempts')} a ON a.order_id = o.id
             LEFT JOIN ${database.table('commerce_attempt_reservations')} r ON r.order_id = o.id
             LEFT JOIN ${database.table('commerce_receipts')} p ON p.id = r.origin_receipt_id
             WHERE o.cart_id = $1`,
            [first.cartId],
          );
          expect(census).toStrictEqual([
            { orders: winners, attempts: winners, reservations: winners, receipts: winners },
          ]);
        });
      } finally {
        // Release the blocker before settling the waiter so a failed assertion cannot strand it.
        try {
          if (owner.isTransactionActive) await owner.rollbackTransaction();
          if (waiting !== undefined) await Promise.allSettled([waiting]);
          if (waiter.isTransactionActive) await waiter.rollbackTransaction();
        } finally {
          await Promise.allSettled([owner.release(), waiter.release()]);
        }
      }
    },
  );
});
