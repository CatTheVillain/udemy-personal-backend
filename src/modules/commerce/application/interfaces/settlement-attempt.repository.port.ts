import type { Nullable } from '#shared/types/absence.types';

import type {
  RepoCreateSettlementAttemptInput,
  RepoCreateSettlementAttemptResult,
  RepoFindSettlementAttemptInput,
  RepoTransitionSettlementAttemptInput,
  RepoTransitionSettlementAttemptResult,
} from '../contracts/settlement-attempt.contracts';
import type { SettlementAttempt } from '../../domain/settlement-attempt.types';

/** Owns the attempt row and guards its transition from RESERVED to a terminal state. */
export interface SettlementAttemptRepositoryPort {
  create(input: RepoCreateSettlementAttemptInput): Promise<RepoCreateSettlementAttemptResult>;
  findLocked(input: RepoFindSettlementAttemptInput): Promise<Nullable<SettlementAttempt>>;
  transition(
    input: RepoTransitionSettlementAttemptInput,
  ): Promise<RepoTransitionSettlementAttemptResult>;
}
