import { createHash } from 'node:crypto';

import type { CommerceOutboxPayload } from '../../domain/commerce-outbox-event.types';
import type { PayloadDigest } from '../../domain/synthetic-notification-delivery.types';

/** Hashes the versioned payload in the same field order as its persisted encoding. */
export function digestSyntheticNotification(payload: CommerceOutboxPayload): PayloadDigest {
  const { schemaVersion, eventId, orderId, actorId, currencyCode, totalMinorUnits, capturedAt } =
    payload;
  return createHash('sha256')
    .update(
      JSON.stringify({
        schemaVersion,
        eventId,
        orderId,
        actorId,
        currencyCode,
        totalMinorUnits,
        capturedAt,
      }),
    )
    .digest('hex');
}
