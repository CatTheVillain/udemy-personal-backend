import { isUuid } from '#shared/validation/uuid.validation';
import type { CartItem } from '../../../domain/cart-item.types';
import type { CartItemRow } from '../entities/cart-item.entity';
import {
  CommercePersistenceInvariantError,
  formatCommerceInstant,
  parseCommerceInstant,
} from './commerce-persistence-values';
import { isNonnegativePostgresInteger } from './funding-account.persistence-mapper';

/** Maps the literal CartItem row and validates the persisted values. */
export class CartItemPersistenceMapper {
  public toRow(record: CartItem): CartItemRow {
    const row: CartItemRow = {
      id: record.id,
      cart_id: record.cartId,
      course_id: record.courseId,
      quantity: record.quantity,
      created_at: parseCommerceInstant(record.createdAt),
      updated_at: parseCommerceInstant(record.updatedAt),
      version: record.version,
    };
    validateRow(row);
    return row;
  }

  public toRecord(row: CartItemRow): CartItem {
    validateRow(row);
    return {
      id: row.id,
      cartId: row.cart_id,
      courseId: row.course_id,
      quantity: row.quantity,
      createdAt: formatCommerceInstant(row.created_at),
      updatedAt: formatCommerceInstant(row.updated_at),
      version: row.version,
    };
  }
}

function validateRow(row: CartItemRow): void {
  if (
    !isUuid(row.id) ||
    !isUuid(row.cart_id) ||
    !isUuid(row.course_id) ||
    row.quantity !== 1 ||
    !isNonnegativePostgresInteger(row.version)
  ) {
    throw new CommercePersistenceInvariantError();
  }
}
