import { CommerceReceiptCodec } from './receipt.codec';

const instant = '2026-11-04T12:34:56.789Z';
const firstId = 'a252124e-f25f-40aa-b14f-65cbe1695970';
const secondId = 'de4356da-c11d-4da7-9cda-ba4ca1df1c68';
const thirdId = 'e3d726ac-d26e-42be-a525-fb48adb8eacb';

const provision = {
  kind: 'PROVISION_SUCCESS',
  status: 201,
  code: 'provisioned',
  accountId: firstId,
  currencyCode: 'USD',
  initialMinorUnits: 1500,
  createdAt: instant,
} as const;

const reservation = {
  reservationId: firstId,
  attemptId: secondId,
  accountId: thirdId,
  reservedAt: instant,
  expiresAt: '2026-11-04T13:34:56.789Z',
  capturedAt: null,
  releasedAt: null,
  expiredAt: null,
} as const;

const captured = {
  kind: 'CAPTURE_SUCCESS',
  status: 200,
  code: 'captured',
  orderId: firstId,
  currencyCode: 'USD',
  totalMinorUnits: 1500,
  reservation: { ...reservation, capturedAt: instant },
} as const;

const reserved = {
  kind: 'RESERVE_SUCCESS',
  status: 201,
  code: 'reserved',
  orderId: firstId,
  currencyCode: 'USD',
  totalMinorUnits: 1500,
  items: [
    {
      courseId: firstId,
      courseRevisionId: secondId,
      unitPriceMinorUnits: 1500,
      currencyCode: 'USD',
      quantity: 1,
      lineTotalMinorUnits: 1500,
    },
  ],
  reservation,
} as const;

const released = {
  ...captured,
  kind: 'RELEASE_SUCCESS',
  code: 'released',
  reservation: { ...reservation, releasedAt: instant },
} as const;

const provisionConflictCodes = [
  'account_already_exists',
  'idempotency_key_conflict',
  'idempotency_key_busy',
] as const;

const reserveConflictCodes = [
  'cart_empty',
  'course_not_purchasable',
  'catalog_snapshot_unavailable',
  'funding_account_unavailable',
  'currency_mismatch',
  'insufficient_funds',
  'idempotency_key_conflict',
  'idempotency_key_busy',
] as const;

const terminalConflictCodes = [
  'reservation_not_capturable',
  'reservation_expired',
  'reservation_already_terminal',
  'idempotency_key_conflict',
  'idempotency_key_busy',
] as const;

const validPayloads = [
  provision,
  reserved,
  captured,
  released,
  ...provisionConflictCodes.map(
    (code) => ({ kind: 'PROVISION_PROBLEM', status: 409, code }) as const,
  ),
  ...reserveConflictCodes.map((code) => ({ kind: 'RESERVE_PROBLEM', status: 409, code }) as const),
  { kind: 'RESERVE_PROBLEM', status: 404, code: 'cart_not_found' },
  { kind: 'RESERVE_PROBLEM', status: 404, code: 'order_course_not_found' },
  ...terminalConflictCodes.flatMap((code) => [
    { kind: 'CAPTURE_PROBLEM', status: 409, code } as const,
    { kind: 'RELEASE_PROBLEM', status: 409, code } as const,
  ]),
  { kind: 'CAPTURE_PROBLEM', status: 404, code: 'order_not_found' },
  { kind: 'RELEASE_PROBLEM', status: 404, code: 'order_not_found' },
] as const;

describe('Commerce receipt codec', () => {
  const codec = new CommerceReceiptCodec();

  it('decodes a valid provision success without losing any frozen fields', () => {
    expect(codec.decode({ serialized: JSON.stringify(provision) })).toStrictEqual({
      kind: 'DECODED',
      payload: provision,
    });
  });

  it.each([
    ['INVALID_JSON', '{"kind":'],
    ['UNKNOWN_KIND', JSON.stringify({ ...provision, kind: 'UNKNOWN' })],
    ['INVALID_FIELD', JSON.stringify({ ...provision, accountId: 'not-a-uuid' })],
    ['INVALID_INSTANT', JSON.stringify({ ...provision, createdAt: '2026-11-31T12:34:56.789Z' })],
    ['INVALID_STATUS_CODE_PAIR', JSON.stringify({ ...provision, status: 409 })],
    [
      'INVALID_TERMINAL_TIMESTAMPS',
      JSON.stringify({
        ...captured,
        reservation: { ...captured.reservation, releasedAt: instant },
      }),
    ],
  ])('classifies %s without returning invalid payload data', (reason, serialized) => {
    expect(codec.decode({ serialized })).toStrictEqual({ kind: 'CORRUPT', reason });
  });

  it.each(validPayloads)('preserves every field in $kind/$code', (payload) => {
    const { serialized } = codec.encode({ payload });
    expect(typeof serialized).toBe('string');
    expect(JSON.parse(serialized)).toStrictEqual(payload);
    expect(codec.decode({ serialized: JSON.stringify(payload) })).toStrictEqual({
      kind: 'DECODED',
      payload,
    });
  });

  it('rejects extra fields on structurally assignable encode input', () => {
    const injected = 'synthetic-field-never-serialize';
    const payload = { ...provision, internalDetail: injected };
    expect(() => codec.encode({ payload })).toThrow();
    expect(() => codec.encode({ payload })).not.toThrow(injected);
  });

  it.each([
    ['non-object', null],
    ['extra top-level field', { ...provision, availableMinorUnits: 42 }],
    ['missing required field', { kind: 'PROVISION_PROBLEM', status: 409 }],
    ['string amount', { ...provision, initialMinorUnits: '1500' }],
    ['fractional amount', { ...provision, initialMinorUnits: 0.5 }],
    ['noncanonical currency', { ...provision, currencyCode: 'usd' }],
    ['non-array items', { ...reserved, items: {} }],
    ['invalid quantity', { ...reserved, items: [{ ...reserved.items[0], quantity: 2 }] }],
    [
      'extra reserve item field',
      { ...reserved, items: [{ ...reserved.items[0], actorId: firstId }] },
    ],
    [
      'extra reservation field',
      { ...reserved, reservation: { ...reservation, secret: 'ignore-me' } },
    ],
  ])('rejects a closed-shape or primitive violation (%s)', (_case, payload) => {
    expect(codec.decode({ serialized: JSON.stringify(payload) })).toStrictEqual({
      kind: 'CORRUPT',
      reason: 'INVALID_FIELD',
    });
  });

  it.each([
    { kind: 'RESERVE_PROBLEM', status: 404, code: 'funding_account_unavailable' },
    { kind: 'RESERVE_PROBLEM', status: 409, code: 'cart_not_found' },
    { kind: 'RESERVE_PROBLEM', status: 409, code: 'order_course_not_found' },
    { kind: 'CAPTURE_PROBLEM', status: 409, code: 'order_not_found' },
    { kind: 'RELEASE_PROBLEM', status: 404, code: 'reservation_already_terminal' },
    { ...captured, code: 'released' },
    { ...released, code: 'captured' },
  ])('rejects illegal $kind/$status/$code', (payload) => {
    expect(codec.decode({ serialized: JSON.stringify(payload) })).toStrictEqual({
      kind: 'CORRUPT',
      reason: 'INVALID_STATUS_CODE_PAIR',
    });
  });

  it.each([
    ['missing captured instant', { ...captured, reservation }],
    ['missing released instant', { ...released, reservation }],
    [
      'capture with expiry',
      { ...captured, reservation: { ...captured.reservation, expiredAt: instant } },
    ],
    [
      'release with capture',
      { ...released, reservation: { ...released.reservation, capturedAt: instant } },
    ],
  ])('rejects inconsistent terminal timestamps (%s)', (_case, payload) => {
    expect(codec.decode({ serialized: JSON.stringify(payload) })).toStrictEqual({
      kind: 'CORRUPT',
      reason: 'INVALID_TERMINAL_TIMESTAMPS',
    });
  });
});
