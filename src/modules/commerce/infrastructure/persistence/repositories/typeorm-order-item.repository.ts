import type { EntityManager } from 'typeorm';

import type {
  RepoInsertOrderItemInput,
  RepoInsertOrderItemResult,
  RepoListLockedOrderItemsInput,
} from '../../../application/contracts/order-item.contracts';
import type { OrderItemRepositoryPort } from '../../../application/interfaces/order-item.repository.port';
import type { OrderItem } from '../../../domain/order-item.types';
import type { OrderItemRow } from '../entities/order-item.entity';
import type { OrderItemPersistenceMapper } from '../mappers/order-item.persistence-mapper';
import { CommercePersistenceError, CommerceTransactionQuery } from './commerce-transaction-query';

/** Persists immutable purchase lines after the caller locks the Catalog revision before the Order. */
export class TypeOrmOrderItemRepository implements OrderItemRepositoryPort {
  private readonly sql: CommerceTransactionQuery;

  public constructor(
    manager: EntityManager,
    private readonly mapper: OrderItemPersistenceMapper,
  ) {
    this.sql = new CommerceTransactionQuery(manager);
  }

  public async insert(input: RepoInsertOrderItemInput): Promise<RepoInsertOrderItemResult> {
    const schema = this.sql.transactionSchema();
    const item = this.mapper.toRow(input.item);
    // Serialize line insertion with terminal transitions on the same Order.
    const [reservedOrder] = await this.sql.query<unknown[]>(
      `SELECT id FROM ${schema}.commerce_orders WHERE id = $1 AND status = 'RESERVED' FOR UPDATE`,
      [item.order_id],
    );
    if (reservedOrder === undefined) throw new CommercePersistenceError();

    const [row] = await this.sql.query<OrderItemRow[]>(
      `INSERT INTO ${schema}.commerce_order_items
        (id, order_id, course_id, course_revision_id, unit_price_minor_units, currency_code,
         quantity, line_total_minor_units, position)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (order_id, course_id) DO NOTHING
       RETURNING *`,
      [
        item.id,
        item.order_id,
        item.course_id,
        item.course_revision_id,
        item.unit_price_minor_units,
        item.currency_code,
        item.quantity,
        item.line_total_minor_units,
        item.position,
      ],
    );
    return row === undefined
      ? { kind: 'DUPLICATE' }
      : { kind: 'INSERTED', item: this.mapper.toRecord(row) };
  }

  public async listLocked(input: RepoListLockedOrderItemsInput): Promise<ReadonlyArray<OrderItem>> {
    const table = `${this.sql.transactionSchema()}.commerce_order_items`;
    const rows = await this.sql.query<OrderItemRow[]>(
      `SELECT * FROM ${table} WHERE order_id = $1 ORDER BY position, id FOR UPDATE`,
      [input.orderId],
    );
    return rows.map((row) => this.mapper.toRecord(row));
  }
}
