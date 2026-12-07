import type { UtcInstant, Uuid } from './commerce-receipt.types';
import type { OutboxDedupeKey } from './commerce-outbox-event.types';

export type PayloadDigest = string;

/** Idempotency receipt for the synthetic notification sink. */
export interface SyntheticNotificationDelivery {
  readonly id: Uuid;
  readonly outboxEventId: Uuid;
  readonly dedupeKey: OutboxDedupeKey;
  readonly payloadDigest: PayloadDigest;
  readonly deliveredAt: UtcInstant;
}
