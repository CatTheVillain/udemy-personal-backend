import { isUuid } from '#shared/validation/uuid.validation';
import type { SettlementAttempt } from '../../../domain/settlement-attempt.types';
import type { SettlementAttemptRow } from '../entities/settlement-attempt.entity';
import {
  CommercePersistenceInvariantError,
  formatCommerceInstant,
  formatNullableCommerceInstant,
  isCommerceSettlementState,
  parseCommerceInstant,
  parseNullableCommerceInstant,
} from './commerce-persistence-values';
import { isNonnegativePostgresInteger } from './funding-account.persistence-mapper';

/** Maps the literal SettlementAttempt row and validates the persisted values. */
export class SettlementAttemptPersistenceMapper {
  public toRow(record: SettlementAttempt): SettlementAttemptRow {
    const row: SettlementAttemptRow = {
      id: record.id,
      order_id: record.orderId,
      state: record.state,
      expires_at: parseCommerceInstant(record.expiresAt),
      captured_at: parseNullableCommerceInstant(record.capturedAt),
      released_at: parseNullableCommerceInstant(record.releasedAt),
      expired_at: parseNullableCommerceInstant(record.expiredAt),
      version: record.version,
    };
    validateRow(row);
    return row;
  }

  public toRecord(row: SettlementAttemptRow): SettlementAttempt {
    validateRow(row);
    return {
      id: row.id,
      orderId: row.order_id,
      state: row.state,
      expiresAt: formatCommerceInstant(row.expires_at),
      capturedAt: formatNullableCommerceInstant(row.captured_at),
      releasedAt: formatNullableCommerceInstant(row.released_at),
      expiredAt: formatNullableCommerceInstant(row.expired_at),
      version: row.version,
    };
  }
}

function validateRow(row: SettlementAttemptRow): void {
  if (
    !isUuid(row.id) ||
    !isUuid(row.order_id) ||
    !isCommerceSettlementState(row.state) ||
    !isNonnegativePostgresInteger(row.version)
  ) {
    throw new CommercePersistenceInvariantError();
  }
}
