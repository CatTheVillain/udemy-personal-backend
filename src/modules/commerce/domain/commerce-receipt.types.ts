import type { Nullable } from '#shared/types/absence.types';

export type Uuid = string;
export type CurrencyCode = string;
export type MinorUnit = number;
export type UtcInstant = string;
export type EntityVersion = number;
export type IdempotencyKey = string;
export type RequestFingerprint = string;
export type QuantityOne = 1;
export type ReceiptState = 'PENDING' | 'COMPLETED';
export type CommerceOperation = 'PROVISION' | 'RESERVE' | 'CAPTURE' | 'RELEASE';

/** Durable identity and frozen outcome of one actor-scoped Commerce operation. */
export interface CommerceReceipt {
  readonly id: Uuid;
  readonly actorId: Uuid;
  readonly idempotencyKey: IdempotencyKey;
  readonly operation: CommerceOperation;
  readonly requestFingerprint: RequestFingerprint;
  readonly state: ReceiptState;
  readonly frozenPayload: Nullable<FrozenReceiptPayload>;
  readonly createdAt: UtcInstant;
  readonly completedAt: Nullable<UtcInstant>;
  readonly version: EntityVersion;
}

export interface FrozenReserveItem {
  readonly courseId: Uuid;
  readonly courseRevisionId: Uuid;
  readonly unitPriceMinorUnits: MinorUnit;
  readonly currencyCode: CurrencyCode;
  readonly quantity: QuantityOne;
  readonly lineTotalMinorUnits: MinorUnit;
}

export interface FrozenReservation {
  readonly reservationId: Uuid;
  readonly attemptId: Uuid;
  readonly accountId: Uuid;
  readonly reservedAt: UtcInstant;
  readonly expiresAt: UtcInstant;
  readonly capturedAt: Nullable<UtcInstant>;
  readonly releasedAt: Nullable<UtcInstant>;
  readonly expiredAt: Nullable<UtcInstant>;
}

export interface FrozenProvisionSuccess {
  readonly kind: 'PROVISION_SUCCESS';
  readonly status: 201;
  readonly code: 'provisioned';
  readonly accountId: Uuid;
  readonly currencyCode: CurrencyCode;
  readonly initialMinorUnits: MinorUnit;
  readonly createdAt: UtcInstant;
}

export interface FrozenProvisionProblem {
  readonly kind: 'PROVISION_PROBLEM';
  readonly status: 409;
  readonly code: 'account_already_exists' | 'idempotency_key_conflict' | 'idempotency_key_busy';
}

export interface FrozenReserveSuccess {
  readonly kind: 'RESERVE_SUCCESS';
  readonly status: 201;
  readonly code: 'reserved';
  readonly orderId: Uuid;
  readonly currencyCode: CurrencyCode;
  readonly totalMinorUnits: MinorUnit;
  readonly items: ReadonlyArray<FrozenReserveItem>;
  readonly reservation: FrozenReservation;
}

export interface FrozenReserveProblem {
  readonly kind: 'RESERVE_PROBLEM';
  readonly status: 404 | 409;
  readonly code: FrozenReserveProblemCode;
}

export type FrozenReserveProblemCode =
  | 'cart_not_found'
  | 'cart_empty'
  | 'order_course_not_found'
  | 'course_not_purchasable'
  | 'catalog_snapshot_unavailable'
  | 'funding_account_unavailable'
  | 'currency_mismatch'
  | 'insufficient_funds'
  | 'order_total_out_of_range'
  | 'idempotency_key_conflict'
  | 'idempotency_key_busy';

export interface FrozenTerminalSuccess {
  readonly kind: 'CAPTURE_SUCCESS' | 'RELEASE_SUCCESS';
  readonly status: 200;
  readonly code: 'captured' | 'released';
  readonly orderId: Uuid;
  readonly currencyCode: CurrencyCode;
  readonly totalMinorUnits: MinorUnit;
  readonly reservation: FrozenReservation;
}

export interface FrozenTerminalProblem {
  readonly kind: 'CAPTURE_PROBLEM' | 'RELEASE_PROBLEM';
  readonly status: 404 | 409;
  readonly code: FrozenTerminalProblemCode;
}

export type FrozenTerminalProblemCode =
  | 'order_not_found'
  | 'reservation_not_capturable'
  | 'reservation_expired'
  | 'reservation_already_terminal'
  | 'idempotency_key_conflict'
  | 'idempotency_key_busy';

export type FrozenReceiptPayload =
  | FrozenProvisionSuccess
  | FrozenProvisionProblem
  | FrozenReserveSuccess
  | FrozenReserveProblem
  | FrozenTerminalSuccess
  | FrozenTerminalProblem;
