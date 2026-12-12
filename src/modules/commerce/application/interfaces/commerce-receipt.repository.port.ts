import type { Nullable } from '#shared/types/absence.types';
import type {
  CommerceReceipt,
  EntityVersion,
  FrozenReceiptPayload,
  IdempotencyKey,
  RequestFingerprint,
  UtcInstant,
  Uuid,
} from '../../domain/commerce-receipt.types';

/** Receipt operations participate in the caller's Commerce transaction. */
export interface CommerceReceiptRepositoryPort {
  admit(input: RepoAdmitReceiptInput): Promise<RepoAdmitReceiptResult>;
  complete(input: RepoCompleteReceiptInput): Promise<RepoCompleteReceiptResult>;
  /** Locks the trusted internal receipt ID until the caller ends the transaction. */
  findLocked(input: RepoFindReceiptInput): Promise<Nullable<CommerceReceipt>>;
}

export interface RepoAdmitTimedReceiptInput {
  readonly receipt: CommerceReceipt;
}

export interface PendingReserveReceiptIdentity {
  readonly id: Uuid;
  readonly actorId: Uuid;
  readonly idempotencyKey: IdempotencyKey;
  readonly requestFingerprint: RequestFingerprint;
}

/** Reserve admission uses database time so replay never needs the business clock. */
export interface RepoAdmitUntimedReserveReceiptInput {
  readonly reserve: PendingReserveReceiptIdentity;
}

export type TerminalReceiptOperation = 'CAPTURE' | 'RELEASE';

export interface PendingTerminalReceiptIdentity extends PendingReserveReceiptIdentity {
  readonly operation: TerminalReceiptOperation;
}

export interface RepoAdmitUntimedTerminalReceiptInput {
  readonly terminal: PendingTerminalReceiptIdentity;
}

export type RepoAdmitReceiptInput =
  | RepoAdmitTimedReceiptInput
  | RepoAdmitUntimedReserveReceiptInput
  | RepoAdmitUntimedTerminalReceiptInput;

export interface RepoCompleteReceiptInput {
  readonly receiptId: Uuid;
  readonly payload: FrozenReceiptPayload;
  /** Omit to let the database record the time of the completion statement. */
  readonly completedAt?: UtcInstant;
  readonly expectedVersion: EntityVersion;
}

export interface RepoFindReceiptInput {
  readonly receiptId: Uuid;
}

export interface RepoAdmitReceiptResultInserted {
  readonly kind: 'INSERTED';
  readonly receipt: CommerceReceipt;
}

export interface RepoAdmitReceiptResultExactReplay {
  readonly kind: 'EXACT_REPLAY';
  readonly receipt: CommerceReceipt;
}

export interface RepoAdmitReceiptResultMismatch {
  readonly kind: 'MISMATCH';
}

export interface RepoAdmitReceiptResultPendingBusy {
  readonly kind: 'PENDING_BUSY';
}

export type RepoAdmitReceiptResult =
  | RepoAdmitReceiptResultInserted
  | RepoAdmitReceiptResultExactReplay
  | RepoAdmitReceiptResultMismatch
  | RepoAdmitReceiptResultPendingBusy;

export interface RepoCompleteReceiptResultCompleted {
  readonly kind: 'COMPLETED';
  readonly receipt: CommerceReceipt;
}

export interface RepoCompleteReceiptResultMissing {
  readonly kind: 'MISSING';
}

export interface RepoCompleteReceiptResultVersionMismatch {
  readonly kind: 'VERSION_MISMATCH';
}

export interface RepoCompleteReceiptResultInvariantCorrupt {
  readonly kind: 'INVARIANT_CORRUPT';
}

export type RepoCompleteReceiptResult =
  | RepoCompleteReceiptResultCompleted
  | RepoCompleteReceiptResultMissing
  | RepoCompleteReceiptResultVersionMismatch
  | RepoCompleteReceiptResultInvariantCorrupt;
