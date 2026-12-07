import type {
  CurrencyCode,
  EntityVersion,
  MinorUnit,
  Uuid,
} from '../../domain/commerce-receipt.types';
import type { FundingAccount } from '../../domain/funding-account.types';

export interface RepoFindFundingAccountInput {
  readonly actorId: Uuid;
  readonly currencyCode: CurrencyCode;
}

export interface RepoCreateFundingAccountInput {
  readonly account: FundingAccount;
}

export interface RepoMoveAvailableToHeldInput {
  readonly accountId: Uuid;
  readonly reservationId: Uuid;
  readonly amount: MinorUnit;
  readonly expectedVersion: EntityVersion;
}

export interface RepoMoveHeldToCapturedInput {
  readonly accountId: Uuid;
  readonly reservationId: Uuid;
  readonly amount: MinorUnit;
  readonly expectedVersion: EntityVersion;
}

export interface RepoMoveHeldToAvailableInput {
  readonly accountId: Uuid;
  readonly reservationId: Uuid;
  readonly amount: MinorUnit;
  readonly expectedVersion: EntityVersion;
}

export interface RepoCreateFundingAccountResultCreated {
  readonly kind: 'CREATED';
  readonly account: FundingAccount;
}

export interface RepoCreateFundingAccountResultDuplicate {
  readonly kind: 'DUPLICATE';
}

export type RepoCreateFundingAccountResult =
  RepoCreateFundingAccountResultCreated | RepoCreateFundingAccountResultDuplicate;

export interface RepoMoveAvailableToHeldResultMoved {
  readonly kind: 'MOVED';
  readonly account: FundingAccount;
}

export interface RepoMoveAvailableToHeldResultAccountMissing {
  readonly kind: 'ACCOUNT_MISSING';
}

export interface RepoMoveAvailableToHeldResultInsufficientAvailable {
  readonly kind: 'INSUFFICIENT_AVAILABLE';
}

export interface RepoMoveAvailableToHeldResultVersionMismatch {
  readonly kind: 'VERSION_MISMATCH';
}

export interface RepoMoveAvailableToHeldResultInvariantCorrupt {
  readonly kind: 'INVARIANT_CORRUPT';
}

export type RepoMoveAvailableToHeldResult =
  | RepoMoveAvailableToHeldResultMoved
  | RepoMoveAvailableToHeldResultAccountMissing
  | RepoMoveAvailableToHeldResultInsufficientAvailable
  | RepoMoveAvailableToHeldResultVersionMismatch
  | RepoMoveAvailableToHeldResultInvariantCorrupt;

export interface RepoMoveHeldResultMoved {
  readonly kind: 'MOVED';
  readonly account: FundingAccount;
}

export interface RepoMoveHeldResultAccountMissing {
  readonly kind: 'ACCOUNT_MISSING';
}

export interface RepoMoveHeldResultHeldAmountMismatch {
  readonly kind: 'HELD_AMOUNT_MISMATCH';
}

export interface RepoMoveHeldResultVersionMismatch {
  readonly kind: 'VERSION_MISMATCH';
}

export interface RepoMoveHeldResultInvariantCorrupt {
  readonly kind: 'INVARIANT_CORRUPT';
}

export type RepoMoveHeldResult =
  | RepoMoveHeldResultMoved
  | RepoMoveHeldResultAccountMissing
  | RepoMoveHeldResultHeldAmountMismatch
  | RepoMoveHeldResultVersionMismatch
  | RepoMoveHeldResultInvariantCorrupt;
