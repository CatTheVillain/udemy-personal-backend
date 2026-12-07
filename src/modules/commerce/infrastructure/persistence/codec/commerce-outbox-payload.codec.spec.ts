import { randomUUID } from 'node:crypto';

import {
  CommerceOutboxPayloadCodec,
  CommerceOutboxPayloadError,
} from './commerce-outbox-payload.codec';

describe('CommerceOutboxPayloadCodec', () => {
  const codec = new CommerceOutboxPayloadCodec();
  const payload = {
    schemaVersion: 1 as const,
    eventId: randomUUID(),
    orderId: randomUUID(),
    actorId: randomUUID(),
    currencyCode: 'USD',
    totalMinorUnits: 25,
    capturedAt: '2026-12-07T14:00:00.000Z',
  };

  it('round trips only the exact version-one captured-order payload', () => {
    expect(codec.decode(codec.encode(payload))).toStrictEqual(payload);
  });

  it('rejects unknown fields, unsupported versions and malformed scalar values', () => {
    expect(() => codec.decode(JSON.stringify({ ...payload, extra: true }))).toThrow(
      CommerceOutboxPayloadError,
    );
    expect(() => codec.decode(JSON.stringify({ ...payload, schemaVersion: 2 }))).toThrow(
      CommerceOutboxPayloadError,
    );
    expect(() => codec.decode(JSON.stringify({ ...payload, capturedAt: '2026-12-07' }))).toThrow(
      CommerceOutboxPayloadError,
    );
    expect(() => codec.encode({ ...payload, totalMinorUnits: -1 })).toThrow(
      CommerceOutboxPayloadError,
    );
  });
});
