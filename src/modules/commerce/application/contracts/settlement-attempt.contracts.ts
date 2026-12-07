import type { EntityVersion, UtcInstant, Uuid } from '../../domain/commerce-receipt.types';
import type { SettlementAttempt, SettlementState } from '../../domain/settlement-attempt.types';

export interface RepoCreateSettlementAttemptInput {
  readonly attempt: SettlementAttempt;
}

export interface RepoFindSettlementAttemptInput {
  readonly attemptId: Uuid;
}

export interface RepoTransitionSettlementAttemptInput {
  readonly attemptId: Uuid;
  readonly fromState: SettlementState;
  readonly toState: SettlementState;
  readonly at: UtcInstant;
  readonly expectedVersion: EntityVersion;
}

export interface RepoCreateSettlementAttemptResultCreated {
  readonly kind: 'CREATED';
  readonly attempt: SettlementAttempt;
}

export interface RepoCreateSettlementAttemptResultDuplicate {
  readonly kind: 'DUPLICATE';
}

export type RepoCreateSettlementAttemptResult =
  RepoCreateSettlementAttemptResultCreated | RepoCreateSettlementAttemptResultDuplicate;

export interface RepoTransitionSettlementAttemptResultTransitioned {
  readonly kind: 'TRANSITIONED';
  readonly attempt: SettlementAttempt;
}

export interface RepoTransitionSettlementAttemptResultMissing {
  readonly kind: 'MISSING';
}

export interface RepoTransitionSettlementAttemptResultIllegalState {
  readonly kind: 'ILLEGAL_STATE';
}

export interface RepoTransitionSettlementAttemptResultVersionMismatch {
  readonly kind: 'VERSION_MISMATCH';
}

export type RepoTransitionSettlementAttemptResult =
  | RepoTransitionSettlementAttemptResultTransitioned
  | RepoTransitionSettlementAttemptResultMissing
  | RepoTransitionSettlementAttemptResultIllegalState
  | RepoTransitionSettlementAttemptResultVersionMismatch;
