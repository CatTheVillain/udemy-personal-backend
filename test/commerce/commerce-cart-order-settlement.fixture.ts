import { randomUUID } from 'node:crypto';

import { EntityManager } from 'typeorm';

import { TypeOrmCatalogCommerceSnapshotFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-commerce-snapshot.factory';
import type { AttemptReservation } from '../../src/modules/commerce/domain/attempt-reservation.types';
import type { OrderItem } from '../../src/modules/commerce/domain/order-item.types';
import type { Order } from '../../src/modules/commerce/domain/order.types';
import type { SettlementAttempt } from '../../src/modules/commerce/domain/settlement-attempt.types';
import { FundingAccountPersistenceMapper } from '../../src/modules/commerce/infrastructure/persistence/mappers/funding-account.persistence-mapper';
import { TypeOrmCommerceReceiptRepository } from '../../src/modules/commerce/infrastructure/persistence/repositories/typeorm-commerce-receipt.repository';
import { TypeOrmFundingAccountRepository } from '../../src/modules/commerce/infrastructure/persistence/repositories/typeorm-funding-account.repository';
import { CartPersistenceMapper } from '../../src/modules/commerce/infrastructure/persistence/mappers/cart.persistence-mapper';
import { TypeOrmCartRepository } from '../../src/modules/commerce/infrastructure/persistence/repositories/typeorm-cart.repository';
import { CartItemPersistenceMapper } from '../../src/modules/commerce/infrastructure/persistence/mappers/cart-item.persistence-mapper';
import { TypeOrmCartItemRepository } from '../../src/modules/commerce/infrastructure/persistence/repositories/typeorm-cart-item.repository';
import { OrderPersistenceMapper } from '../../src/modules/commerce/infrastructure/persistence/mappers/order.persistence-mapper';
import { TypeOrmOrderRepository } from '../../src/modules/commerce/infrastructure/persistence/repositories/typeorm-order.repository';
import { OrderItemPersistenceMapper } from '../../src/modules/commerce/infrastructure/persistence/mappers/order-item.persistence-mapper';
import { TypeOrmOrderItemRepository } from '../../src/modules/commerce/infrastructure/persistence/repositories/typeorm-order-item.repository';
import { SettlementAttemptPersistenceMapper } from '../../src/modules/commerce/infrastructure/persistence/mappers/settlement-attempt.persistence-mapper';
import { TypeOrmSettlementAttemptRepository } from '../../src/modules/commerce/infrastructure/persistence/repositories/typeorm-settlement-attempt.repository';
import { AttemptReservationPersistenceMapper } from '../../src/modules/commerce/infrastructure/persistence/mappers/attempt-reservation.persistence-mapper';
import { TypeOrmAttemptReservationRepository } from '../../src/modules/commerce/infrastructure/persistence/repositories/typeorm-attempt-reservation.repository';
import {
  prepareAcceptedCatalogInitial,
  publishCatalogInitial,
} from '../fixtures/catalog-publication-lock.fixture';
import {
  accountSeed,
  admitReceipt,
  completeReceipt,
  expiresAt,
  FundingLedgerFixture,
  purchaseGraph,
  PurchaseGraph,
  receiptRepository,
  reservedAt,
  reserveSuccess,
} from './commerce-funding-ledger.fixture';

export interface ItemPair {
  readonly courseId: string;
  readonly courseRevisionId: string;
}

export type CommerceTable =
  | 'commerce_carts'
  | 'commerce_cart_items'
  | 'commerce_orders'
  | 'commerce_order_items'
  | 'commerce_settlement_attempts'
  | 'commerce_attempt_reservations'
  | 'commerce_receipts'
  | 'commerce_funding_accounts';

export function table(database: FundingLedgerFixture, name: CommerceTable): string {
  return `"${database.schemaName}".${name}`;
}

export interface CommerceRepositories {
  readonly carts: TypeOrmCartRepository;
  readonly cartItems: TypeOrmCartItemRepository;
  readonly orders: TypeOrmOrderRepository;
  readonly orderItems: TypeOrmOrderItemRepository;
  readonly attempts: TypeOrmSettlementAttemptRepository;
  readonly reservations: TypeOrmAttemptReservationRepository;
  readonly funding: TypeOrmFundingAccountRepository;
  readonly receipts: TypeOrmCommerceReceiptRepository;
}

export function repositories(manager: EntityManager): CommerceRepositories {
  return {
    carts: new TypeOrmCartRepository(manager, new CartPersistenceMapper()),
    cartItems: new TypeOrmCartItemRepository(manager, new CartItemPersistenceMapper()),
    orders: new TypeOrmOrderRepository(manager, new OrderPersistenceMapper()),
    orderItems: new TypeOrmOrderItemRepository(manager, new OrderItemPersistenceMapper()),
    attempts: new TypeOrmSettlementAttemptRepository(
      manager,
      new SettlementAttemptPersistenceMapper(),
    ),
    reservations: new TypeOrmAttemptReservationRepository(
      manager,
      new AttemptReservationPersistenceMapper(),
    ),
    funding: new TypeOrmFundingAccountRepository(manager, new FundingAccountPersistenceMapper()),
    receipts: receiptRepository(manager),
  };
}

export async function publishPair(database: FundingLedgerFixture, price = 20): Promise<ItemPair> {
  const accepted = await prepareAcceptedCatalogInitial(database.source, database.schemaName, price);
  const courseRevisionId = await publishCatalogInitial(database.source, accepted);
  return { courseId: accepted.courseId, courseRevisionId };
}

export function orderRecord(graph: PurchaseGraph): Order {
  return {
    id: graph.orderId,
    actorId: graph.account.actorId,
    cartId: graph.cartId,
    currencyCode: graph.account.currencyCode,
    totalMinorUnits: graph.amount,
    status: 'RESERVED',
    createdAt: reservedAt,
    updatedAt: reservedAt,
    version: 1,
  };
}

export function orderItem(
  orderId: string,
  pair: ItemPair,
  position: number,
  price: number,
): OrderItem {
  return {
    id: randomUUID(),
    orderId,
    ...pair,
    position,
    currencyCode: 'USD',
    quantity: 1,
    unitPriceMinorUnits: price,
    lineTotalMinorUnits: price,
  };
}

export function attemptRecord(graph: PurchaseGraph): SettlementAttempt {
  return {
    id: graph.attemptId,
    orderId: graph.orderId,
    state: 'RESERVED',
    expiresAt,
    capturedAt: null,
    releasedAt: null,
    expiredAt: null,
    version: 1,
  };
}

export function reservationRecord(graph: PurchaseGraph): AttemptReservation {
  return {
    id: graph.reservationId,
    attemptId: graph.attemptId,
    orderId: graph.orderId,
    accountId: graph.account.id,
    heldMinorUnits: graph.amount,
    state: 'RESERVED',
    reservedAt,
    capturedAt: null,
    releasedAt: null,
    expiredAt: null,
    originReceiptId: graph.receipt.id,
    version: 1,
  };
}

export async function newGraph(
  database: FundingLedgerFixture,
  available = 80,
  held = 20,
): Promise<PurchaseGraph> {
  const account = accountSeed(available, held);
  await database.insertAccount(database.source.manager, account);
  const cartId = await database.seedCart(account.actorId);
  return purchaseGraph(account, cartId, 20);
}

export async function seedGraph(
  database: FundingLedgerFixture,
  pairs: readonly ItemPair[] = [],
  expires = expiresAt,
  reservationId = randomUUID(),
): Promise<PurchaseGraph> {
  const graph = { ...(await newGraph(database)), reservationId };
  await database.source.transaction(async (manager) => {
    await admitReceipt(manager, graph.receipt);
    await database.insertOrderAndAttempt(manager, graph);
    await database.lockAccount(manager, graph.account.id);
    await database.insertReservation(manager, graph);
    const ordered = pairs.map((pair, index) =>
      orderItem(graph.orderId, pair, index, index === 0 ? 20 : 0),
    );
    for (const item of ordered) await rawOrderItem(database, manager, item);
    await manager.query(
      `UPDATE ${table(database, 'commerce_settlement_attempts')} SET expires_at = $2 WHERE id = $1`,
      [graph.attemptId, expires],
    );
    const frozen = reserveSuccess(graph);
    await completeReceipt(manager, graph.receipt, {
      ...frozen,
      items:
        ordered.length === 0
          ? frozen.items
          : ordered.map(
              ({
                courseId,
                courseRevisionId,
                currencyCode,
                quantity,
                unitPriceMinorUnits,
                lineTotalMinorUnits,
              }) => ({
                courseId,
                courseRevisionId,
                currencyCode,
                quantity,
                unitPriceMinorUnits,
                lineTotalMinorUnits,
              }),
            ),
      reservation: { ...frozen.reservation, expiresAt: expires },
    });
  });
  return graph;
}

export function rawOrderItem(
  database: FundingLedgerFixture,
  manager: EntityManager,
  item: OrderItem,
): Promise<unknown> {
  return manager.query(
    `INSERT INTO ${table(database, 'commerce_order_items')}
     (id, order_id, course_id, course_revision_id, unit_price_minor_units,
      currency_code, quantity, line_total_minor_units, position)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [
      item.id,
      item.orderId,
      item.courseId,
      item.courseRevisionId,
      item.unitPriceMinorUnits,
      item.currencyCode,
      item.quantity,
      item.lineTotalMinorUnits,
      item.position,
    ],
  );
}

export function rawRow(
  manager: EntityManager,
  database: FundingLedgerFixture,
  name: CommerceTable,
  id: string,
): Promise<unknown> {
  return manager.query(`SELECT * FROM ${table(database, name)} WHERE id = $1`, [id]);
}

export async function lockPurchasablePair(
  manager: EntityManager,
  actorId: string,
  pair: ItemPair,
): Promise<void> {
  await expect(
    TypeOrmCatalogCommerceSnapshotFactory.withManager(manager).snapshots.lockPurchasableSnapshots({
      actorId,
      courseIds: [pair.courseId],
    }),
  ).resolves.toMatchObject({
    kind: 'SUCCESS',
    snapshots: [expect.objectContaining(pair)],
  });
}
