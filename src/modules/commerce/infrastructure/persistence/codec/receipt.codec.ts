import type {
  ReceiptCodec,
  ReceiptCodecCorruptionReason,
  ReceiptCodecDecodeInput,
  ReceiptCodecDecodeResult,
  ReceiptCodecEncodeInput,
  ReceiptCodecEncodeResult,
} from '../../../application/contracts/commerce-receipt.contracts';
import type {
  CurrencyCode,
  FrozenProvisionSuccess,
  FrozenReceiptPayload,
  FrozenReservation,
  FrozenReserveItem,
  MinorUnit,
  UtcInstant,
} from '../../../domain/commerce-receipt.types';
import type { Nullable } from '#shared/types/absence.types';
import { isUuid } from '#shared/validation/uuid.validation';

type PayloadFields = Record<string, unknown>;

const PROVISION_PROBLEM_CODES = [
  'account_already_exists',
  'idempotency_key_conflict',
  'idempotency_key_busy',
] as const;
const RESERVE_PROBLEM_CODES = [
  'cart_not_found',
  'cart_empty',
  'order_course_not_found',
  'course_not_purchasable',
  'catalog_snapshot_unavailable',
  'funding_account_unavailable',
  'currency_mismatch',
  'insufficient_funds',
  'order_total_out_of_range',
  'idempotency_key_conflict',
  'idempotency_key_busy',
] as const;
const TERMINAL_PROBLEM_CODES = [
  'order_not_found',
  'reservation_not_capturable',
  'reservation_expired',
  'reservation_already_terminal',
  'idempotency_key_conflict',
  'idempotency_key_busy',
] as const;

class InvalidFrozenPayloadError extends Error {
  public constructor(public readonly reason: ReceiptCodecCorruptionReason) {
    super('Invalid frozen Commerce receipt payload.');
  }
}

/** Validates both untrusted stored JSON and results submitted for freezing. */
export class CommerceReceiptCodec implements ReceiptCodec {
  public encode(input: ReceiptCodecEncodeInput): ReceiptCodecEncodeResult {
    try {
      return { serialized: JSON.stringify(readPayload(input.payload)) };
    } catch (error: unknown) {
      if (error instanceof InvalidFrozenPayloadError) {
        throw new Error('Invalid frozen Commerce receipt payload.');
      }
      throw error;
    }
  }

  public decode(input: ReceiptCodecDecodeInput): ReceiptCodecDecodeResult {
    let value: unknown;
    try {
      value = JSON.parse(input.serialized);
    } catch {
      return { kind: 'CORRUPT', reason: 'INVALID_JSON' };
    }

    try {
      return { kind: 'DECODED', payload: readPayload(value) };
    } catch (error: unknown) {
      if (error instanceof InvalidFrozenPayloadError) {
        return { kind: 'CORRUPT', reason: error.reason };
      }
      throw error;
    }
  }
}

/** A frozen instant uses the same canonical UTC representation as persisted Date values. */
export function isUtcInstant(value: unknown): value is UtcInstant {
  if (typeof value !== 'string') return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function readPayload(value: unknown): FrozenReceiptPayload {
  requireValid(isFields(value), 'INVALID_FIELD');
  switch (value.kind) {
    case 'PROVISION_SUCCESS':
      return readProvisionSuccess(value);
    case 'RESERVE_SUCCESS':
      return readOrderSuccess(value, value.kind);
    case 'CAPTURE_SUCCESS':
    case 'RELEASE_SUCCESS':
      return readOrderSuccess(value, value.kind);
    case 'PROVISION_PROBLEM':
    case 'RESERVE_PROBLEM':
    case 'CAPTURE_PROBLEM':
    case 'RELEASE_PROBLEM':
      return readProblem(value, value.kind);
    default:
      throw new InvalidFrozenPayloadError('UNKNOWN_KIND');
  }
}

function readProvisionSuccess(value: PayloadFields): FrozenProvisionSuccess {
  requireKeys(value, [
    'kind',
    'status',
    'code',
    'accountId',
    'currencyCode',
    'initialMinorUnits',
    'createdAt',
  ]);
  const { status, code, accountId, currencyCode, initialMinorUnits, createdAt } = value;
  requireValid(status === 201 && code === 'provisioned', 'INVALID_STATUS_CODE_PAIR');
  requireValid(
    isUuid(accountId) && isCurrencyCode(currencyCode) && isMinorUnit(initialMinorUnits),
    'INVALID_FIELD',
  );
  requireValid(isUtcInstant(createdAt), 'INVALID_INSTANT');
  return {
    kind: 'PROVISION_SUCCESS',
    status,
    code,
    accountId,
    currencyCode,
    initialMinorUnits,
    createdAt,
  };
}

type ProblemKind = 'PROVISION_PROBLEM' | 'RESERVE_PROBLEM' | 'CAPTURE_PROBLEM' | 'RELEASE_PROBLEM';

function readProblem(value: PayloadFields, kind: ProblemKind): FrozenReceiptPayload {
  requireKeys(value, ['kind', 'status', 'code']);
  const { status, code } = value;
  if (kind === 'PROVISION_PROBLEM') {
    requireValid(
      status === 409 && isOneOf(code, PROVISION_PROBLEM_CODES),
      'INVALID_STATUS_CODE_PAIR',
    );
    return { kind, status, code };
  }
  if (kind === 'RESERVE_PROBLEM') {
    requireValid(isOneOf(code, RESERVE_PROBLEM_CODES), 'INVALID_STATUS_CODE_PAIR');
    const expectedStatus =
      code === 'cart_not_found' || code === 'order_course_not_found' ? 404 : 409;
    requireValid(status === expectedStatus, 'INVALID_STATUS_CODE_PAIR');
    return { kind, status: expectedStatus, code };
  }
  requireValid(isOneOf(code, TERMINAL_PROBLEM_CODES), 'INVALID_STATUS_CODE_PAIR');
  const expectedStatus = code === 'order_not_found' ? 404 : 409;
  requireValid(status === expectedStatus, 'INVALID_STATUS_CODE_PAIR');
  return { kind, status: expectedStatus, code };
}

type OrderSuccessKind = 'RESERVE_SUCCESS' | 'CAPTURE_SUCCESS' | 'RELEASE_SUCCESS';

function readOrderSuccess(value: PayloadFields, kind: OrderSuccessKind): FrozenReceiptPayload {
  const keys = [
    'kind',
    'status',
    'code',
    'orderId',
    'currencyCode',
    'totalMinorUnits',
    'reservation',
  ];
  if (kind === 'RESERVE_SUCCESS') keys.push('items');
  requireKeys(value, keys);
  const { status, code, orderId, currencyCode, totalMinorUnits } = value;
  requireValid(
    isUuid(orderId) && isCurrencyCode(currencyCode) && isMinorUnit(totalMinorUnits),
    'INVALID_FIELD',
  );
  const reservation = readReservation(value.reservation);

  if (kind === 'RESERVE_SUCCESS') {
    requireValid(status === 201 && code === 'reserved', 'INVALID_STATUS_CODE_PAIR');
    requireValid(
      reservation.capturedAt === null &&
        reservation.releasedAt === null &&
        reservation.expiredAt === null,
      'INVALID_TERMINAL_TIMESTAMPS',
    );
    requireValid(Array.isArray(value.items), 'INVALID_FIELD');
    const items = Array.from(value.items, readReserveItem);
    return { kind, status, code, orderId, currencyCode, totalMinorUnits, items, reservation };
  }

  const capture = kind === 'CAPTURE_SUCCESS';
  const expectedCode = capture ? 'captured' : 'released';
  requireValid(status === 200 && code === expectedCode, 'INVALID_STATUS_CODE_PAIR');
  requireValid(
    reservation.expiredAt === null &&
      (capture
        ? reservation.capturedAt !== null && reservation.releasedAt === null
        : reservation.releasedAt !== null && reservation.capturedAt === null),
    'INVALID_TERMINAL_TIMESTAMPS',
  );
  return { kind, status, code: expectedCode, orderId, currencyCode, totalMinorUnits, reservation };
}

function readReserveItem(value: unknown): FrozenReserveItem {
  requireValid(isFields(value), 'INVALID_FIELD');
  requireKeys(value, [
    'courseId',
    'courseRevisionId',
    'unitPriceMinorUnits',
    'currencyCode',
    'quantity',
    'lineTotalMinorUnits',
  ]);
  const {
    courseId,
    courseRevisionId,
    unitPriceMinorUnits,
    currencyCode,
    quantity,
    lineTotalMinorUnits,
  } = value;
  requireValid(
    isUuid(courseId) &&
      isUuid(courseRevisionId) &&
      isMinorUnit(unitPriceMinorUnits) &&
      isCurrencyCode(currencyCode) &&
      quantity === 1 &&
      isMinorUnit(lineTotalMinorUnits),
    'INVALID_FIELD',
  );
  return {
    courseId,
    courseRevisionId,
    unitPriceMinorUnits,
    currencyCode,
    quantity,
    lineTotalMinorUnits,
  };
}

function readReservation(value: unknown): FrozenReservation {
  requireValid(isFields(value), 'INVALID_FIELD');
  requireKeys(value, [
    'reservationId',
    'attemptId',
    'accountId',
    'reservedAt',
    'expiresAt',
    'capturedAt',
    'releasedAt',
    'expiredAt',
  ]);
  const {
    reservationId,
    attemptId,
    accountId,
    reservedAt,
    expiresAt,
    capturedAt,
    releasedAt,
    expiredAt,
  } = value;
  requireValid(isUuid(reservationId) && isUuid(attemptId) && isUuid(accountId), 'INVALID_FIELD');
  requireValid(
    isUtcInstant(reservedAt) &&
      isUtcInstant(expiresAt) &&
      isNullableUtcInstant(capturedAt) &&
      isNullableUtcInstant(releasedAt) &&
      isNullableUtcInstant(expiredAt),
    'INVALID_INSTANT',
  );
  return {
    reservationId,
    attemptId,
    accountId,
    reservedAt,
    expiresAt,
    capturedAt,
    releasedAt,
    expiredAt,
  };
}

function isFields(value: unknown): value is PayloadFields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireKeys(value: PayloadFields, keys: readonly string[]): void {
  requireValid(
    Reflect.ownKeys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key)),
    'INVALID_FIELD',
  );
}

function requireValid(condition: boolean, reason: ReceiptCodecCorruptionReason): asserts condition {
  if (!condition) throw new InvalidFrozenPayloadError(reason);
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return allowed.some((candidate) => candidate === value);
}

function isCurrencyCode(value: unknown): value is CurrencyCode {
  return typeof value === 'string' && value.length === 3 && /^[A-Z]{3}$/.test(value);
}

function isMinorUnit(value: unknown): value is MinorUnit {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2147483647;
}

function isNullableUtcInstant(value: unknown): value is Nullable<UtcInstant> {
  return value === null || isUtcInstant(value);
}
