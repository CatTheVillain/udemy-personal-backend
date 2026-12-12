import type { EntityManager } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import type {
  ActorScopedTerminalRoutingReadModel,
  RepoCreateOrderInput,
  RepoCreateOrderResult,
  RepoFindOrderInput,
  RepoReadActorScopedTerminalRoutingInput,
  RepoTransitionOrderInput,
  RepoTransitionOrderResult,
} from '../../../application/contracts/order.contracts';
import type { OrderRepositoryPort } from '../../../application/interfaces/order.repository.port';
import type { Order } from '../../../domain/order.types';
import type { OrderRow } from '../entities/order.entity';
import type { OrderPersistenceMapper } from '../mappers/order.persistence-mapper';
import {
  isCommerceSettlementState,
  parseCommerceInstant,
} from '../mappers/commerce-persistence-values';
import {
  CommerceRoutingPersistenceMapper,
  type CommerceTerminalRoutingRow,
} from '../mappers/commerce-routing.persistence-mapper';
import { POSTGRES_INTEGER_MAX } from '../mappers/funding-account.persistence-mapper';
import { CommercePersistenceError, CommerceTransactionQuery } from './commerce-transaction-query';

/** Owns purchase headers and reads actor-scoped terminal hints without taking row locks. */
export class TypeOrmOrderRepository implements OrderRepositoryPort {
  private readonly sql: CommerceTransactionQuery;
  private readonly routingMapper = new CommerceRoutingPersistenceMapper();

  public constructor(
    manager: EntityManager,
    private readonly mapper: OrderPersistenceMapper,
  ) {
    this.sql = new CommerceTransactionQuery(manager);
  }

  public async create(input: RepoCreateOrderInput): Promise<RepoCreateOrderResult> {
    const table = `${this.sql.transactionSchema()}.commerce_orders`;
    const order = this.mapper.toRow(input.order);
    const [row] = await this.sql.query<OrderRow[]>(
      `INSERT INTO ${table}
        (id, actor_id, cart_id, currency_code, total_minor_units,
         status, created_at, updated_at, version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO NOTHING
       RETURNING *`,
      [
        order.id,
        order.actor_id,
        order.cart_id,
        order.currency_code,
        order.total_minor_units,
        order.status,
        order.created_at,
        order.updated_at,
        order.version,
      ],
    );
    return row === undefined
      ? { kind: 'DUPLICATE' }
      : { kind: 'CREATED', order: this.mapper.toRecord(row) };
  }

  public async findLocked(input: RepoFindOrderInput): Promise<Nullable<Order>> {
    const table = `${this.sql.transactionSchema()}.commerce_orders`;
    const [row] = await this.sql.query<OrderRow[]>(
      `SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`,
      [input.orderId],
    );
    return row === undefined ? null : this.mapper.toRecord(row);
  }

  public async readActorScopedTerminalRouting(
    input: RepoReadActorScopedTerminalRoutingInput,
  ): Promise<Nullable<ActorScopedTerminalRoutingReadModel>> {
    const schema = this.sql.schema();
    // Retain an owned Order when any required binding fails, so the mapper can fail safely.
    const rows = await this.sql.query<CommerceTerminalRoutingRow[]>(
      `SELECT purchase.id AS order_id, purchase.actor_id, attempt.id AS attempt_id,
              reservation.id AS reservation_id, account.id AS account_id,
              origin.id AS origin_receipt_id, item.id AS order_item_id, item.course_id AS item_course_id,
              item.course_revision_id AS item_course_revision_id
       FROM ${schema}.commerce_orders AS purchase
       LEFT JOIN ${schema}.commerce_settlement_attempts AS attempt
         ON attempt.order_id = purchase.id
       LEFT JOIN ${schema}.commerce_attempt_reservations AS reservation
         ON reservation.attempt_id = attempt.id AND reservation.order_id = purchase.id
         AND reservation.held_minor_units = purchase.total_minor_units
       LEFT JOIN ${schema}.commerce_funding_accounts AS account
         ON account.id = reservation.account_id AND account.actor_id = purchase.actor_id
         AND account.currency_code = purchase.currency_code
       LEFT JOIN ${schema}.commerce_receipts AS origin
         ON origin.id = reservation.origin_receipt_id AND origin.actor_id = purchase.actor_id
         AND origin.operation = 'RESERVE'
       LEFT JOIN ${schema}.commerce_order_items AS item
         ON item.order_id = purchase.id AND account.id IS NOT NULL AND origin.id IS NOT NULL
       WHERE purchase.id = $1 AND purchase.actor_id = $2
       ORDER BY item.position, item.id`,
      [input.orderId, input.actorId],
    );
    return this.routingMapper.toTerminalRouting(rows, input.includeOrderItemIds ?? false);
  }

  public async transition(input: RepoTransitionOrderInput): Promise<RepoTransitionOrderResult> {
    const table = `${this.sql.transactionSchema()}.commerce_orders`;
    const order = await this.findLocked(input);
    if (order === null) return { kind: 'MISSING' };
    if (
      order.status !== 'RESERVED' ||
      input.fromState !== 'RESERVED' ||
      !isCommerceSettlementState(input.toState) ||
      input.toState === 'RESERVED'
    ) {
      return { kind: 'ILLEGAL_STATE' };
    }
    if (order.version !== input.expectedVersion) return { kind: 'VERSION_MISMATCH' };
    if (order.version === POSTGRES_INTEGER_MAX) throw new CommercePersistenceError();

    const updated = await this.sql.updateOne<OrderRow>(
      `UPDATE ${table}
       SET status = $2,
           updated_at = $3,
           version = version + 1
       WHERE id = $1 AND status = 'RESERVED' AND version = $4 AND version < $5
       RETURNING *`,
      [
        input.orderId,
        input.toState,
        parseCommerceInstant(input.at),
        input.expectedVersion,
        POSTGRES_INTEGER_MAX,
      ],
    );
    return { kind: 'TRANSITIONED', order: this.mapper.toRecord(updated) };
  }
}
