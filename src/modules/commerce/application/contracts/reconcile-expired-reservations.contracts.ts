import type { Nullable } from '#shared/types/absence.types';
import type { UtcInstant } from '../../domain/commerce-receipt.types';
import type { CommerceTransactionPort } from '../interfaces/commerce-transaction.port';
import type { ExpirySelectionCursor } from './attempt-reservation.contracts';
import type { Clock } from './provision-funding-account.contracts';

/** The selection bound never substitutes for the authoritative clock under lock. */
export interface ReconcileExpiredReservationsInput {
  readonly selectionNow: UtcInstant;
  readonly limit: number;
}

export interface ReconcileExpiredReservationsResult {
  readonly examined: number;
  readonly expired: number;
  readonly skippedNotEligible: number;
  readonly failures: number;
}

/** A worker-only continuation so a failed row cannot starve later candidates. */
export interface ReconcileExpiredReservationsPageInput extends ReconcileExpiredReservationsInput {
  readonly after?: ExpirySelectionCursor;
}

export interface ReconcileExpiredReservationsPageResult {
  readonly result: ReconcileExpiredReservationsResult;
  readonly next: Nullable<ExpirySelectionCursor>;
}

export interface ReconcileExpiredReservationsDependencies {
  readonly transactions: CommerceTransactionPort;
  readonly clock: Clock;
}
