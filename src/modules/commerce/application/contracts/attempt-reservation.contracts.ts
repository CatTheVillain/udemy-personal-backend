import type { CommerceOrderRevisionLockHint } from '../../../catalog/application/contracts/catalog-commerce-snapshot.contracts';
import type { EntityVersion, UtcInstant, Uuid } from '../../domain/commerce-receipt.types';
import type { AttemptReservation } from '../../domain/attempt-reservation.types';
import type { SettlementState } from '../../domain/settlement-attempt.types';

/** A persisted candidate for the caller's independent expiry transaction. */
export interface AttemptReservationExpiryCandidate {
  readonly reservationId: Uuid;
  readonly attemptId: Uuid;
  readonly orderId: Uuid;
  readonly originReceiptId: Uuid;
  readonly actorId: Uuid;
  readonly accountId: Uuid;
  readonly reservationState: SettlementState;
  readonly attemptState: SettlementState;
  readonly expiresAt: UtcInstant;
  readonly orderItems: ReadonlyArray<CommerceOrderRevisionLockHint>;
  readonly orderItemIds?: ReadonlyArray<Uuid>;
}

/** Position in the expiry scan's deterministic (expiration, reservation ID) order. */
export interface ExpirySelectionCursor {
  readonly expiresAt: UtcInstant;
  readonly reservationId: Uuid;
}

export interface RepoCreateAttemptReservationInput {
  readonly reservation: AttemptReservation;
}

export interface RepoFindAttemptReservationInput {
  readonly reservationId: Uuid;
}

export interface RepoSelectExpiryCandidatesInput {
  readonly selectionBefore: UtcInstant;
  readonly limit: number;
  readonly includeOrderItemIds?: boolean;
  readonly after?: ExpirySelectionCursor;
}

export interface RepoTransitionAttemptReservationInput {
  readonly reservationId: Uuid;
  readonly fromState: SettlementState;
  readonly toState: SettlementState;
  readonly at: UtcInstant;
  readonly expectedVersion: EntityVersion;
}

export interface RepoCreateAttemptReservationResultCreated {
  readonly kind: 'CREATED';
  readonly reservation: AttemptReservation;
}

export interface RepoCreateAttemptReservationResultDuplicate {
  readonly kind: 'DUPLICATE';
}

export type RepoCreateAttemptReservationResult =
  RepoCreateAttemptReservationResultCreated | RepoCreateAttemptReservationResultDuplicate;

export interface RepoTransitionAttemptReservationResultTransitioned {
  readonly kind: 'TRANSITIONED';
  readonly reservation: AttemptReservation;
}

export interface RepoTransitionAttemptReservationResultMissing {
  readonly kind: 'MISSING';
}

export interface RepoTransitionAttemptReservationResultIllegalState {
  readonly kind: 'ILLEGAL_STATE';
}

export interface RepoTransitionAttemptReservationResultVersionMismatch {
  readonly kind: 'VERSION_MISMATCH';
}

export type RepoTransitionAttemptReservationResult =
  | RepoTransitionAttemptReservationResultTransitioned
  | RepoTransitionAttemptReservationResultMissing
  | RepoTransitionAttemptReservationResultIllegalState
  | RepoTransitionAttemptReservationResultVersionMismatch;
