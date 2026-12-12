import type { Nullable } from '#shared/types/absence.types';
import type {
  CurrencyCode,
  EntityVersion,
  MinorUnit,
  UtcInstant,
  Uuid,
} from './commerce-receipt.types';

export type OutboxState = 'PENDING' | 'LEASED' | 'DELIVERED' | 'TERMINAL_FAILED';
export type OutboxPayloadVersion = 1;
export type OutboxAttemptCount = number;
export type OutboxDedupeKey = string;
export type OutboxFailureCode = string;

/** Version-one captured-order notification stored before a later dispatcher consumes it. */
export interface CommerceOrderCapturedNotificationV1 {
  readonly schemaVersion: 1;
  readonly eventId: Uuid;
  readonly orderId: Uuid;
  readonly actorId: Uuid;
  readonly currencyCode: CurrencyCode;
  readonly totalMinorUnits: MinorUnit;
  readonly capturedAt: UtcInstant;
}

export type CommerceOutboxPayload = CommerceOrderCapturedNotificationV1;

/** Stored event identity and lease state, independent of the untrusted payload bytes. */
export interface CommerceOutboxEventMetadata {
  readonly id: Uuid;
  readonly orderId: Uuid;
  readonly dedupeKey: OutboxDedupeKey;
  readonly payloadVersion: OutboxPayloadVersion;
  readonly state: OutboxState;
  readonly ownerToken: Nullable<Uuid>;
  readonly leaseExpiresAt: Nullable<UtcInstant>;
  readonly attemptCount: OutboxAttemptCount;
  readonly nextAttemptAt: UtcInstant;
  readonly deliveredAt: Nullable<UtcInstant>;
  readonly permanentFailureCode: Nullable<OutboxFailureCode>;
  readonly lastFailureCode: Nullable<OutboxFailureCode>;
  readonly createdAt: UtcInstant;
  readonly updatedAt: UtcInstant;
  readonly version: EntityVersion;
}

/** Durable Commerce event awaiting post-commit notification delivery. */
export interface CommerceOutboxEvent extends CommerceOutboxEventMetadata {
  readonly payload: CommerceOutboxPayload;
}
