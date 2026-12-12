import { isUuid } from '#shared/validation/uuid.validation';
import type { ClaimedOutboxDispatchEvent } from '../../../application/contracts/commerce-outbox-event.contracts';
import type {
  CommerceOutboxEvent,
  CommerceOutboxEventMetadata,
  CommerceOutboxPayload,
  OutboxState,
} from '../../../domain/commerce-outbox-event.types';
import {
  CommerceOutboxPayloadCodec,
  CommerceOutboxPayloadError,
} from '../codec/commerce-outbox-payload.codec';
import type { CommerceOutboxEventRow } from '../entities/commerce-outbox-event.entity';
import {
  CommercePersistenceInvariantError,
  formatCommerceInstant,
  formatNullableCommerceInstant,
  parseCommerceInstant,
  parseNullableCommerceInstant,
} from './commerce-persistence-values';
import { isNonnegativePostgresInteger } from './funding-account.persistence-mapper';

/** Maps literal outbox rows and rejects corrupt payload or lease state. */
export class CommerceOutboxEventPersistenceMapper {
  private readonly codec = new CommerceOutboxPayloadCodec();

  public toRow(record: CommerceOutboxEvent): CommerceOutboxEventRow {
    const row: CommerceOutboxEventRow = {
      id: record.id,
      order_id: record.orderId,
      dedupe_key: record.dedupeKey,
      payload_version: record.payloadVersion,
      payload_json: this.codec.encode(record.payload),
      state: record.state,
      owner_token: record.ownerToken,
      lease_expires_at: parseNullableCommerceInstant(record.leaseExpiresAt),
      attempt_count: record.attemptCount,
      next_attempt_at: parseCommerceInstant(record.nextAttemptAt),
      delivered_at: parseNullableCommerceInstant(record.deliveredAt),
      permanent_failure_code: record.permanentFailureCode,
      last_failure_code: record.lastFailureCode,
      created_at: parseCommerceInstant(record.createdAt),
      updated_at: parseCommerceInstant(record.updatedAt),
      version: record.version,
    };
    validateRow(row);
    if (!matchesPayloadBinding(record.payload, row)) throw new CommercePersistenceInvariantError();
    return row;
  }

  public toRecord(row: CommerceOutboxEventRow): CommerceOutboxEvent {
    const metadata = this.toMetadata(row);
    const payload = this.codec.decode(row.payload_json);
    if (!matchesPayloadBinding(payload, row)) throw new CommercePersistenceInvariantError();
    return { ...metadata, payload };
  }

  /** Retains the lease of an invalid payload so the dispatcher can terminalize that row. */
  public toDispatchClaim(row: CommerceOutboxEventRow): ClaimedOutboxDispatchEvent {
    const metadata = this.toMetadata(row);
    try {
      const payload = this.codec.decode(row.payload_json);
      return { ...metadata, payload: matchesPayloadBinding(payload, row) ? payload : null };
    } catch (error: unknown) {
      if (error instanceof CommerceOutboxPayloadError) return { ...metadata, payload: null };
      throw error;
    }
  }

  public toMetadata(row: CommerceOutboxEventRow): CommerceOutboxEventMetadata {
    validateRow(row);
    return {
      id: row.id,
      orderId: row.order_id,
      dedupeKey: row.dedupe_key,
      payloadVersion: row.payload_version,
      state: row.state,
      ownerToken: row.owner_token,
      leaseExpiresAt: formatNullableCommerceInstant(row.lease_expires_at),
      attemptCount: row.attempt_count,
      nextAttemptAt: formatCommerceInstant(row.next_attempt_at),
      deliveredAt: formatNullableCommerceInstant(row.delivered_at),
      permanentFailureCode: row.permanent_failure_code,
      lastFailureCode: row.last_failure_code,
      createdAt: formatCommerceInstant(row.created_at),
      updatedAt: formatCommerceInstant(row.updated_at),
      version: row.version,
    };
  }
}

function validateRow(row: CommerceOutboxEventRow): void {
  const validState = isOutboxState(row.state);
  const leasing = row.state === 'LEASED';
  const delivered = row.state === 'DELIVERED';
  const terminal = row.state === 'TERMINAL_FAILED';
  if (
    !isUuid(row.id) ||
    !isUuid(row.order_id) ||
    typeof row.dedupe_key !== 'string' ||
    row.dedupe_key.length === 0 ||
    row.payload_version !== 1 ||
    typeof row.payload_json !== 'string' ||
    !validState ||
    !isNonnegativePostgresInteger(row.attempt_count) ||
    !isNonnegativePostgresInteger(row.version) ||
    !validDate(row.next_attempt_at) ||
    !validDate(row.created_at) ||
    !validDate(row.updated_at) ||
    (row.owner_token !== null && !isUuid(row.owner_token)) ||
    (row.lease_expires_at !== null && !validDate(row.lease_expires_at)) ||
    (row.delivered_at !== null && !validDate(row.delivered_at)) ||
    (leasing && (row.owner_token === null || row.lease_expires_at === null)) ||
    (!leasing && (row.owner_token !== null || row.lease_expires_at !== null)) ||
    (delivered && row.delivered_at === null) ||
    (!delivered && row.delivered_at !== null) ||
    (row.attempt_count === 3 && !terminal) ||
    (!terminal && row.permanent_failure_code !== null)
  )
    throw new CommercePersistenceInvariantError();
}

function isOutboxState(value: unknown): value is OutboxState {
  return (
    value === 'PENDING' ||
    value === 'LEASED' ||
    value === 'DELIVERED' ||
    value === 'TERMINAL_FAILED'
  );
}
function validDate(value: unknown): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}
function matchesPayloadBinding(
  payload: CommerceOutboxPayload,
  row: CommerceOutboxEventRow,
): boolean {
  return (
    payload.schemaVersion === row.payload_version &&
    sameUuid(payload.eventId, row.id) &&
    sameUuid(payload.orderId, row.order_id)
  );
}
function sameUuid(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}
