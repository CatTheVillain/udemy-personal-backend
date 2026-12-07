import { randomBytes, randomUUID } from 'node:crypto';

import { DataSource, EntityManager, QueryRunner } from 'typeorm';

import {
  CommerceOperation,
  CommerceReceipt,
  FrozenReceiptPayload,
  FrozenReserveSuccess,
} from '../../src/modules/commerce/domain/commerce-receipt.types';
import { CommerceReceiptPersistenceMapper } from '../../src/modules/commerce/infrastructure/persistence/mappers/commerce-receipt.persistence-mapper';
import { TypeOrmCommerceReceiptRepository } from '../../src/modules/commerce/infrastructure/persistence/repositories/typeorm-commerce-receipt.repository';
import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import { allocateLoopbackPort } from '../fixtures/catalog-publication-lock.fixture';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  IsolatedPostgresPlan,
  IsolatedPostgresRun,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';

export const reservedAt = '2026-11-04T12:34:56.789Z';
export const completedAt = '2026-11-04T12:35:00.000Z';
export const expiresAt = '2026-11-04T13:34:56.789Z';

type LedgerTable =
  | 'commerce_funding_accounts'
  | 'commerce_carts'
  | 'commerce_orders'
  | 'commerce_settlement_attempts'
  | 'commerce_attempt_reservations'
  | 'commerce_receipts';

export interface AccountSeed {
  readonly id: string;
  readonly actorId: string;
  readonly currencyCode: string;
  readonly initialMinorUnits: number;
  readonly availableMinorUnits: number;
  readonly heldMinorUnits: number;
  readonly capturedMinorUnits: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
}

export interface LedgerBuckets {
  readonly initial: number;
  readonly available: number;
  readonly held: number;
  readonly captured: number;
  readonly version: number;
}

export interface PurchaseGraph {
  readonly orderId: string;
  readonly attemptId: string;
  readonly reservationId: string;
  readonly cartId: string;
  readonly amount: number;
  readonly account: AccountSeed;
  readonly receipt: CommerceReceipt;
}

export function accountSeed(available: number, held = 0, captured = 0): AccountSeed {
  return {
    id: randomUUID(),
    actorId: randomUUID(),
    currencyCode: 'USD',
    initialMinorUnits: available + held + captured,
    availableMinorUnits: available,
    heldMinorUnits: held,
    capturedMinorUnits: captured,
    createdAt: reservedAt,
    updatedAt: completedAt,
    version: 1,
  };
}

export function purchaseGraph(account: AccountSeed, cartId: string, amount: number): PurchaseGraph {
  return {
    account,
    cartId,
    amount,
    orderId: randomUUID(),
    attemptId: randomUUID(),
    reservationId: randomUUID(),
    receipt: pendingReceipt(account.actorId, 'RESERVE'),
  };
}

export function pendingReceipt(actorId: string, operation: CommerceOperation): CommerceReceipt {
  return {
    id: randomUUID(),
    actorId,
    idempotencyKey: randomUUID(),
    operation,
    requestFingerprint: randomBytes(32).toString('hex'),
    state: 'PENDING',
    frozenPayload: null,
    createdAt: reservedAt,
    completedAt: null,
    version: 1,
  };
}

export function reserveSuccess(graph: PurchaseGraph): FrozenReserveSuccess {
  return {
    kind: 'RESERVE_SUCCESS',
    status: 201,
    code: 'reserved',
    orderId: graph.orderId,
    currencyCode: graph.account.currencyCode,
    totalMinorUnits: graph.amount,
    items: [
      {
        courseId: randomUUID(),
        courseRevisionId: randomUUID(),
        unitPriceMinorUnits: graph.amount,
        currencyCode: graph.account.currencyCode,
        quantity: 1,
        lineTotalMinorUnits: graph.amount,
      },
    ],
    reservation: {
      reservationId: graph.reservationId,
      attemptId: graph.attemptId,
      accountId: graph.account.id,
      reservedAt,
      expiresAt,
      capturedAt: null,
      releasedAt: null,
      expiredAt: null,
    },
  };
}

export function receiptRepository(manager: EntityManager): TypeOrmCommerceReceiptRepository {
  return new TypeOrmCommerceReceiptRepository(manager, new CommerceReceiptPersistenceMapper());
}

export async function admitReceipt(
  manager: EntityManager,
  receipt: CommerceReceipt,
): Promise<void> {
  await expect(receiptRepository(manager).admit({ receipt })).resolves.toStrictEqual({
    kind: 'INSERTED',
    receipt,
  });
}

export async function completeReceipt(
  manager: EntityManager,
  receipt: CommerceReceipt,
  payload: FrozenReceiptPayload,
): Promise<void> {
  await expect(
    receiptRepository(manager).complete({
      receiptId: receipt.id,
      payload,
      completedAt,
      expectedVersion: receipt.version,
    }),
  ).resolves.toStrictEqual({
    kind: 'COMPLETED',
    receipt: {
      ...receipt,
      state: 'COMPLETED',
      frozenPayload: payload,
      completedAt,
      version: receipt.version + 1,
    },
  });
}

export class FundingLedgerFixture {
  private constructor(
    readonly source: DataSource,
    private readonly plan: IsolatedPostgresPlan,
    private readonly run: IsolatedPostgresRun,
  ) {}

  static async start(): Promise<FundingLedgerFixture> {
    const plan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(
        randomBytes(32).toString('hex'),
        await allocateLoopbackPort(),
      ),
    );
    const run = await startIsolatedPostgres(plan);
    try {
      await run.migrate({ createDataSource: createIdentityDataSource });
      const source = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
      await source.initialize();
      return new FundingLedgerFixture(source, plan, run);
    } catch (error) {
      await run.cleanup();
      throw error;
    }
  }

  async stop(): Promise<void> {
    try {
      await this.source.destroy();
    } finally {
      await this.run.cleanup();
    }
  }

  table(table: LedgerTable): string {
    return `"${this.plan.schemaName}".${table}`;
  }

  get schemaName(): string {
    return this.plan.schemaName;
  }

  async withFreshObserver<Result>(
    operation: (runner: QueryRunner) => Promise<Result>,
  ): Promise<Result> {
    const source = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(this.plan));
    await source.initialize();
    const runner = source.createQueryRunner();
    try {
      await runner.connect();
      return await operation(runner);
    } finally {
      try {
        await runner.release();
      } finally {
        await source.destroy();
      }
    }
  }

  async seedCart(actorId: string, id = randomUUID()): Promise<string> {
    await this.source.query(
      `INSERT INTO ${this.table('commerce_carts')} (id, actor_id, created_at, updated_at, version)
       VALUES ($1, $2, $3, $3, 1)`,
      [id, actorId, reservedAt],
    );
    return id;
  }

  insertAccount(manager: EntityManager, account: AccountSeed): Promise<unknown> {
    return manager.query(
      `INSERT INTO ${this.table('commerce_funding_accounts')} (id, actor_id, currency_code,
         initial_minor_units, available_minor_units, held_minor_units, captured_minor_units,
         created_at, updated_at, version) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        account.id,
        account.actorId,
        account.currencyCode,
        account.initialMinorUnits,
        account.availableMinorUnits,
        account.heldMinorUnits,
        account.capturedMinorUnits,
        account.createdAt,
        account.updatedAt,
        account.version,
      ],
    );
  }

  async insertOrderAndAttempt(manager: EntityManager, graph: PurchaseGraph): Promise<void> {
    await manager.query(
      `INSERT INTO ${this.table('commerce_orders')}
        (id, actor_id, cart_id, currency_code, total_minor_units, status, created_at, updated_at, version)
        VALUES ($1, $2, $3, $4, $5, 'RESERVED', $6, $6, 1)`,
      [
        graph.orderId,
        graph.account.actorId,
        graph.cartId,
        graph.account.currencyCode,
        graph.amount,
        reservedAt,
      ],
    );
    await manager.query(
      `INSERT INTO ${this.table('commerce_settlement_attempts')} (id, order_id, state, expires_at, version)
       VALUES ($1, $2, 'RESERVED', $3, 1)`,
      [graph.attemptId, graph.orderId, expiresAt],
    );
  }

  insertReservation(manager: EntityManager, graph: PurchaseGraph): Promise<unknown> {
    return manager.query(
      `INSERT INTO ${this.table('commerce_attempt_reservations')}
        (id, attempt_id, order_id, account_id, held_minor_units, state, reserved_at, origin_receipt_id, version)
        VALUES ($1, $2, $3, $4, $5, 'RESERVED', $6, $7, 1)`,
      [
        graph.reservationId,
        graph.attemptId,
        graph.orderId,
        graph.account.id,
        graph.amount,
        reservedAt,
        graph.receipt.id,
      ],
    );
  }

  async lockOrder(manager: EntityManager, graph: PurchaseGraph): Promise<void> {
    await expect(
      manager.query(`SELECT id FROM ${this.table('commerce_orders')} WHERE id = $1 FOR UPDATE`, [
        graph.orderId,
      ]),
    ).resolves.toStrictEqual([{ id: graph.orderId }]);
  }

  async lockAccount(manager: EntityManager, accountId: string): Promise<void> {
    await expect(
      manager.query(
        `SELECT id FROM ${this.table('commerce_funding_accounts')} WHERE id = $1 FOR UPDATE`,
        [accountId],
      ),
    ).resolves.toStrictEqual([{ id: accountId }]);
  }

  buckets(manager: EntityManager, id: string): Promise<LedgerBuckets[]> {
    return manager.query(
      `SELECT initial_minor_units AS initial, available_minor_units AS available,
              held_minor_units AS held, captured_minor_units AS captured, version
       FROM ${this.table('commerce_funding_accounts')} WHERE id = $1`,
      [id],
    );
  }

  presence(manager: EntityManager, table: LedgerTable, id: string): Promise<unknown> {
    return manager.query(`SELECT id FROM ${this.table(table)} WHERE id = $1`, [id]);
  }
}
