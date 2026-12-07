import { isUuid } from '#shared/validation/uuid.validation';
import type { SyntheticNotificationDelivery } from '../../../domain/synthetic-notification-delivery.types';
import type { SyntheticNotificationDeliveryRow } from '../entities/synthetic-notification-delivery.entity';
import {
  CommercePersistenceInvariantError,
  formatCommerceInstant,
  parseCommerceInstant,
} from './commerce-persistence-values';

/** Maps one synthetic-delivery receipt while keeping the payload digest opaque. */
export class SyntheticNotificationDeliveryPersistenceMapper {
  public toRow(record: SyntheticNotificationDelivery): SyntheticNotificationDeliveryRow {
    const row: SyntheticNotificationDeliveryRow = {
      id: canonicalUuid(record.id),
      outbox_event_id: canonicalUuid(record.outboxEventId),
      dedupe_key: canonicalUuid(record.dedupeKey),
      payload_digest: record.payloadDigest,
      delivered_at: parseCommerceInstant(record.deliveredAt),
    };
    validateRow(row);
    return row;
  }
  public toRecord(row: SyntheticNotificationDeliveryRow): SyntheticNotificationDelivery {
    validateRow(row);
    return {
      id: row.id,
      outboxEventId: row.outbox_event_id,
      dedupeKey: row.dedupe_key,
      payloadDigest: row.payload_digest,
      deliveredAt: formatCommerceInstant(row.delivered_at),
    };
  }
}
function validateRow(row: SyntheticNotificationDeliveryRow): void {
  if (
    !isUuid(row.id) ||
    !isUuid(row.outbox_event_id) ||
    !isUuid(row.dedupe_key) ||
    row.dedupe_key !== row.outbox_event_id ||
    typeof row.payload_digest !== 'string' ||
    row.payload_digest.length === 0 ||
    !(row.delivered_at instanceof Date) ||
    !Number.isFinite(row.delivered_at.getTime())
  )
    throw new CommercePersistenceInvariantError();
}

function canonicalUuid(value: string): string {
  if (!isUuid(value)) throw new CommercePersistenceInvariantError();
  return value.toLowerCase();
}
