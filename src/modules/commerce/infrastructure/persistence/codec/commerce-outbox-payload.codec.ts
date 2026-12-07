import { isUuid } from '#shared/validation/uuid.validation';
import type {
  CommerceOrderCapturedNotificationV1,
  CommerceOutboxPayload,
} from '../../../domain/commerce-outbox-event.types';
import { isUtcInstant } from './receipt.codec';

type PayloadFields = Record<string, unknown>;

/** Rejects malformed or forward-versioned stored notification payloads. */
export class CommerceOutboxPayloadCodec {
  public encode(payload: CommerceOutboxPayload): string {
    return JSON.stringify(readPayload(payload));
  }

  public decode(serialized: string): CommerceOutboxPayload {
    try {
      return readPayload(JSON.parse(serialized));
    } catch (error: unknown) {
      if (error instanceof CommerceOutboxPayloadError) throw error;
      throw new CommerceOutboxPayloadError();
    }
  }
}

/** Safe internal failure for an invalid opaque notification payload. */
export class CommerceOutboxPayloadError extends Error {
  public constructor() {
    super('Commerce outbox payload is invalid.');
  }
}

function readPayload(value: unknown): CommerceOrderCapturedNotificationV1 {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CommerceOutboxPayloadError();
  }
  const payload = value as PayloadFields;
  const keys = [
    'schemaVersion',
    'eventId',
    'orderId',
    'actorId',
    'currencyCode',
    'totalMinorUnits',
    'capturedAt',
  ];
  if (
    Reflect.ownKeys(payload).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(payload, key))
  ) {
    throw new CommerceOutboxPayloadError();
  }
  const { schemaVersion, eventId, orderId, actorId, currencyCode, totalMinorUnits, capturedAt } =
    payload;
  if (
    schemaVersion !== 1 ||
    !isUuid(eventId) ||
    !isUuid(orderId) ||
    !isUuid(actorId) ||
    typeof currencyCode !== 'string' ||
    !/^[A-Z]{3}$/.test(currencyCode) ||
    typeof totalMinorUnits !== 'number' ||
    !Number.isInteger(totalMinorUnits) ||
    totalMinorUnits < 0 ||
    totalMinorUnits > 2147483647 ||
    !isUtcInstant(capturedAt)
  ) {
    throw new CommerceOutboxPayloadError();
  }
  return { schemaVersion, eventId, orderId, actorId, currencyCode, totalMinorUnits, capturedAt };
}
