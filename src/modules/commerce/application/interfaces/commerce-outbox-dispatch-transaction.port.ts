import type { Nullable } from '#shared/types/absence.types';
import type { Uuid } from '../../domain/commerce-receipt.types';
import type { SyntheticNotificationDelivery } from '../../domain/synthetic-notification-delivery.types';
import type {
  ClaimedOutboxDispatchEvent,
  RepoCheckOutboxLeaseInput,
  RepoClaimDueOutboxInput,
  RepoMarkOutboxDeliveredInput,
  RepoMarkOutboxFailureInput,
  RepoMarkOutboxResult,
} from '../contracts/commerce-outbox-event.contracts';
import type { SyntheticNotificationDeliveryRepositoryPort } from './synthetic-notification-delivery.repository.port';

export interface CommerceOutboxDispatchRepositoryPort {
  claimDueForDispatch(
    input: RepoClaimDueOutboxInput,
  ): Promise<ReadonlyArray<ClaimedOutboxDispatchEvent>>;
  lockClaimedForDispatch(input: RepoCheckOutboxLeaseInput): Promise<boolean>;
  markDelivered(input: RepoMarkOutboxDeliveredInput): Promise<RepoMarkOutboxResult>;
  markDispatchFailure(input: RepoMarkOutboxFailureInput): Promise<boolean>;
}

export interface SyntheticNotificationDispatchRepositoryPort extends SyntheticNotificationDeliveryRepositoryPort {
  findByEventId(eventId: Uuid): Promise<Nullable<SyntheticNotificationDelivery>>;
}

/** Post-commit delivery opens transactions with access only to outbox and synthetic receipts. */
export interface CommerceOutboxDispatchTransactionScope {
  readonly outbox: CommerceOutboxDispatchRepositoryPort;
  readonly deliveries: SyntheticNotificationDispatchRepositoryPort;
}

export interface CommerceOutboxDispatchTransactionWork<Result> {
  execute(scope: CommerceOutboxDispatchTransactionScope): Promise<Result>;
}

export interface CommerceOutboxDispatchTransactionPort {
  run<Result>(work: CommerceOutboxDispatchTransactionWork<Result>): Promise<Result>;
}
