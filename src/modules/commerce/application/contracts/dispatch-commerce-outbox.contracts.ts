import type { Nullable } from '#shared/types/absence.types';
import type {
  CommerceOutboxPayload,
  OutboxFailureCode,
} from '../../domain/commerce-outbox-event.types';
import type { UtcInstant, Uuid } from '../../domain/commerce-receipt.types';
import type { SyntheticNotificationDeliveryRepositoryPort } from '../interfaces/synthetic-notification-delivery.repository.port';

export interface DispatchCommerceOutboxInput {
  readonly now: UtcInstant;
  readonly limit: number;
}

export interface DispatchCommerceOutboxResult {
  readonly claimedCount: number;
  readonly deliveredCount: number;
  readonly retryScheduledCount: number;
  readonly terminalFailureCount: number;
}

export interface SyntheticNotificationSinkInput {
  readonly eventId: Uuid;
  readonly payload: CommerceOutboxPayload;
  readonly deliveredAt: UtcInstant;
}

export type SyntheticNotificationSinkOutcome =
  'DELIVERED' | 'TRANSIENT_FAILURE' | 'PERMANENT_FAILURE';

export interface SyntheticNotificationSinkResult {
  readonly kind: SyntheticNotificationSinkOutcome;
  readonly failureCode: Nullable<OutboxFailureCode>;
}

/** Writes only to the synthetic receipt repository bound to the current dispatch transaction. */
export interface SyntheticNotificationSink {
  deliver(
    input: SyntheticNotificationSinkInput,
    deliveries: SyntheticNotificationDeliveryRepositoryPort,
  ): Promise<SyntheticNotificationSinkResult>;
}
