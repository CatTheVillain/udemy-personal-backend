import type { Nullable } from '#shared/types/absence.types';

import type {
  AttemptReservationExpiryCandidate,
  RepoCreateAttemptReservationInput,
  RepoCreateAttemptReservationResult,
  RepoFindAttemptReservationInput,
  RepoSelectExpiryCandidatesInput,
  RepoTransitionAttemptReservationInput,
  RepoTransitionAttemptReservationResult,
} from '../contracts/attempt-reservation.contracts';
import type { AttemptReservation } from '../../domain/attempt-reservation.types';

/** Owns the held reservation row and supplies nonlocking hints for expiry rechecks. */
export interface AttemptReservationRepositoryPort {
  create(input: RepoCreateAttemptReservationInput): Promise<RepoCreateAttemptReservationResult>;
  findLocked(input: RepoFindAttemptReservationInput): Promise<Nullable<AttemptReservation>>;
  /** Selects bounded, due reservation identities without locks. Each candidate needs a locked recheck. */
  selectExpiryCandidates(
    input: RepoSelectExpiryCandidatesInput,
  ): Promise<ReadonlyArray<AttemptReservationExpiryCandidate>>;
  transition(
    input: RepoTransitionAttemptReservationInput,
  ): Promise<RepoTransitionAttemptReservationResult>;
}
