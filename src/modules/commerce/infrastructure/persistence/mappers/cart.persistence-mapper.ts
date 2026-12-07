import { isUuid } from '#shared/validation/uuid.validation';
import type { Cart } from '../../../domain/cart.types';
import type { CartRow } from '../entities/cart.entity';
import {
  CommercePersistenceInvariantError,
  formatCommerceInstant,
  parseCommerceInstant,
} from './commerce-persistence-values';
import { isNonnegativePostgresInteger } from './funding-account.persistence-mapper';

/** Maps the literal Cart row and validates the persisted values. */
export class CartPersistenceMapper {
  public toRow(record: Cart): CartRow {
    const row: CartRow = {
      id: record.id,
      actor_id: record.actorId,
      created_at: parseCommerceInstant(record.createdAt),
      updated_at: parseCommerceInstant(record.updatedAt),
      version: record.version,
    };
    validateRow(row);
    return row;
  }

  public toRecord(row: CartRow): Cart {
    validateRow(row);
    return {
      id: row.id,
      actorId: row.actor_id,
      createdAt: formatCommerceInstant(row.created_at),
      updatedAt: formatCommerceInstant(row.updated_at),
      version: row.version,
    };
  }
}

function validateRow(row: CartRow): void {
  if (!isUuid(row.id) || !isUuid(row.actor_id) || !isNonnegativePostgresInteger(row.version)) {
    throw new CommercePersistenceInvariantError();
  }
}
