import type { Nullable } from '#shared/types/absence.types';
import type {
  CommerceOutboxEvent,
  CommerceOutboxEventMetadata,
  CommerceOutboxPayload,
  OutboxFailureCode,
} from '../../domain/commerce-outbox-event.types';
import type { EntityVersion, UtcInstant, Uuid } from '../../domain/commerce-receipt.types';

export interface RepoInsertOutboxInput {
  readonly event: CommerceOutboxEvent;
}
export interface RepoClaimDueOutboxInput {
  readonly now: UtcInstant;
  readonly leaseUntil: UtcInstant;
  readonly ownerToken: Uuid;
  readonly limit: number;
}
export interface RepoOutboxLeaseIdentity {
  readonly eventId: Uuid;
  readonly ownerToken: Uuid;
  readonly expectedVersion: EntityVersion;
}
export interface RepoCheckOutboxLeaseInput extends RepoOutboxLeaseIdentity {
  readonly at: UtcInstant;
}
export interface RepoMarkOutboxDeliveredInput extends RepoOutboxLeaseIdentity {
  readonly deliveredAt: UtcInstant;
}
export interface RepoMarkOutboxFailureInput extends RepoOutboxLeaseIdentity {
  readonly failedAt: UtcInstant;
  readonly nextAttemptAt: UtcInstant;
  readonly terminalFailureCode: Nullable<OutboxFailureCode>;
  readonly lastFailureCode: OutboxFailureCode;
}
export interface RepoRecoverExpiredOutboxLeasesInput {
  readonly now: UtcInstant;
  readonly limit: number;
}
export interface RepoInsertOutboxResultInserted {
  readonly kind: 'INSERTED';
  readonly event: CommerceOutboxEvent;
}
export interface RepoInsertOutboxResultDuplicate {
  readonly kind: 'DUPLICATE';
}
export type RepoInsertOutboxResult =
  RepoInsertOutboxResultInserted | RepoInsertOutboxResultDuplicate;
export interface RepoClaimDueOutboxResult {
  readonly events: ReadonlyArray<CommerceOutboxEvent>;
}
export interface ClaimedOutboxDispatchEvent extends CommerceOutboxEventMetadata {
  readonly payload: Nullable<CommerceOutboxPayload>;
}
export interface RepoMarkOutboxResultUpdated {
  readonly kind: 'UPDATED';
  readonly event: CommerceOutboxEvent;
}
export interface RepoMarkOutboxResultOwnerTokenMismatch {
  readonly kind: 'OWNER_TOKEN_MISMATCH';
}
export interface RepoMarkOutboxResultLeaseExpired {
  readonly kind: 'LEASE_EXPIRED';
}
export interface RepoMarkOutboxResultVersionMismatch {
  readonly kind: 'VERSION_MISMATCH';
}
export interface RepoMarkOutboxResultInvalidState {
  readonly kind: 'INVALID_STATE';
}
export type RepoMarkOutboxResult =
  | RepoMarkOutboxResultUpdated
  | RepoMarkOutboxResultOwnerTokenMismatch
  | RepoMarkOutboxResultLeaseExpired
  | RepoMarkOutboxResultVersionMismatch
  | RepoMarkOutboxResultInvalidState;
export interface RepoRecoverExpiredOutboxLeasesResult {
  readonly eventIds: ReadonlyArray<Uuid>;
}
