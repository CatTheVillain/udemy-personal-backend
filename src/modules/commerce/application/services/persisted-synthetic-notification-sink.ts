import type {
  SyntheticNotificationSink,
  SyntheticNotificationSinkInput,
  SyntheticNotificationSinkResult,
} from '../contracts/dispatch-commerce-outbox.contracts';
import type { IdFactory } from '../contracts/provision-funding-account.contracts';
import { digestSyntheticNotification } from '../helpers/synthetic-notification-payload-digest';
import type { SyntheticNotificationDeliveryRepositoryPort } from '../interfaces/synthetic-notification-delivery.repository.port';

/** Persists a deduplicated synthetic effect through the caller's dispatch transaction. */
export class PersistedSyntheticNotificationSink implements SyntheticNotificationSink {
  public constructor(private readonly ids: IdFactory) {}

  public async deliver(
    input: SyntheticNotificationSinkInput,
    deliveries: SyntheticNotificationDeliveryRepositoryPort,
  ): Promise<SyntheticNotificationSinkResult> {
    await deliveries.recordOnce({
      delivery: {
        id: this.ids.create(),
        outboxEventId: input.eventId,
        dedupeKey: input.eventId,
        payloadDigest: digestSyntheticNotification(input.payload),
        deliveredAt: input.deliveredAt,
      },
    });
    return { kind: 'DELIVERED', failureCode: null };
  }
}
