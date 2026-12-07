import { isUuid } from '#shared/validation/uuid.validation';
import type { Order } from '../../../domain/order.types';
import type { OrderRow } from '../entities/order.entity';
import {
  CommercePersistenceInvariantError,
  formatCommerceInstant,
  isCommerceCurrency,
  isCommerceSettlementState,
  parseCommerceInstant,
} from './commerce-persistence-values';
import { isNonnegativePostgresInteger } from './funding-account.persistence-mapper';

/** Maps the literal Order row and validates the persisted values. */
export class OrderPersistenceMapper {
  public toRow(record: Order): OrderRow {
    const row: OrderRow = {
      id: record.id,
      actor_id: record.actorId,
      cart_id: record.cartId,
      currency_code: record.currencyCode,
      total_minor_units: record.totalMinorUnits,
      status: record.status,
      created_at: parseCommerceInstant(record.createdAt),
      updated_at: parseCommerceInstant(record.updatedAt),
      version: record.version,
    };
    validateRow(row);
    return row;
  }

  public toRecord(row: OrderRow): Order {
    validateRow(row);
    return {
      id: row.id,
      actorId: row.actor_id,
      cartId: row.cart_id,
      currencyCode: row.currency_code,
      totalMinorUnits: row.total_minor_units,
      status: row.status,
      createdAt: formatCommerceInstant(row.created_at),
      updatedAt: formatCommerceInstant(row.updated_at),
      version: row.version,
    };
  }
}

function validateRow(row: OrderRow): void {
  if (
    !isUuid(row.id) ||
    !isUuid(row.actor_id) ||
    !isUuid(row.cart_id) ||
    !isCommerceCurrency(row.currency_code) ||
    !isNonnegativePostgresInteger(row.total_minor_units) ||
    !isCommerceSettlementState(row.status) ||
    !isNonnegativePostgresInteger(row.version)
  ) {
    throw new CommercePersistenceInvariantError();
  }
}
