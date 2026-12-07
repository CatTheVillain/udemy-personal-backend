import type {
  RepoClaimDueOutboxInput,
  RepoClaimDueOutboxResult,
  RepoInsertOutboxInput,
  RepoInsertOutboxResult,
  RepoMarkOutboxDeliveredInput,
  RepoMarkOutboxFailureInput,
  RepoMarkOutboxResult,
  RepoRecoverExpiredOutboxLeasesInput,
  RepoRecoverExpiredOutboxLeasesResult,
} from '../contracts/commerce-outbox-event.contracts';

/** Outbox operations participating in the caller's Commerce transaction. */
export interface CommerceOutboxEventRepositoryPort {
  insert(input: RepoInsertOutboxInput): Promise<RepoInsertOutboxResult>;
  claimDue(input: RepoClaimDueOutboxInput): Promise<RepoClaimDueOutboxResult>;
  markDelivered(input: RepoMarkOutboxDeliveredInput): Promise<RepoMarkOutboxResult>;
  markFailure(input: RepoMarkOutboxFailureInput): Promise<RepoMarkOutboxResult>;
  recoverExpiredLeases(
    input: RepoRecoverExpiredOutboxLeasesInput,
  ): Promise<RepoRecoverExpiredOutboxLeasesResult>;
}
