import { isUuid } from '#shared/validation/uuid.validation';
import type { AttemptReservation } from '../../../domain/attempt-reservation.types';
import type { AttemptReservationRow } from '../entities/attempt-reservation.entity';
import {
  CommercePersistenceInvariantError,
  formatCommerceInstant,
  formatNullableCommerceInstant,
  isCommerceSettlementState,
  parseCommerceInstant,
  parseNullableCommerceInstant,
} from './commerce-persistence-values';
import { isNonnegativePostgresInteger } from './funding-account.persistence-mapper';

/** Maps the literal AttemptReservation row and validates the persisted values. */
export class AttemptReservationPersistenceMapper {
  public toRow(record: AttemptReservation): AttemptReservationRow {
    const row: AttemptReservationRow = {
      id: record.id,
      attempt_id: record.attemptId,
      order_id: record.orderId,
      account_id: record.accountId,
      held_minor_units: record.heldMinorUnits,
      state: record.state,
      reserved_at: parseCommerceInstant(record.reservedAt),
      captured_at: parseNullableCommerceInstant(record.capturedAt),
      released_at: parseNullableCommerceInstant(record.releasedAt),
      expired_at: parseNullableCommerceInstant(record.expiredAt),
      origin_receipt_id: record.originReceiptId,
      version: record.version,
    };
    validateRow(row);
    return row;
  }

  public toRecord(row: AttemptReservationRow): AttemptReservation {
    validateRow(row);
    return {
      id: row.id,
      attemptId: row.attempt_id,
      orderId: row.order_id,
      accountId: row.account_id,
      heldMinorUnits: row.held_minor_units,
      state: row.state,
      reservedAt: formatCommerceInstant(row.reserved_at),
      capturedAt: formatNullableCommerceInstant(row.captured_at),
      releasedAt: formatNullableCommerceInstant(row.released_at),
      expiredAt: formatNullableCommerceInstant(row.expired_at),
      originReceiptId: row.origin_receipt_id,
      version: row.version,
    };
  }
}

function validateRow(row: AttemptReservationRow): void {
  if (
    !isUuid(row.id) ||
    !isUuid(row.attempt_id) ||
    !isUuid(row.order_id) ||
    !isUuid(row.account_id) ||
    !isNonnegativePostgresInteger(row.held_minor_units) ||
    !isCommerceSettlementState(row.state) ||
    !isUuid(row.origin_receipt_id) ||
    !isNonnegativePostgresInteger(row.version)
  ) {
    throw new CommercePersistenceInvariantError();
  }
}
