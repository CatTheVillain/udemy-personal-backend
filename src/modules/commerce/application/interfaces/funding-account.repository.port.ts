import type { Nullable } from '#shared/types/absence.types';
import type { FundingAccount } from '../../domain/funding-account.types';
import type {
  RepoCreateFundingAccountInput,
  RepoCreateFundingAccountResult,
  RepoFindFundingAccountInput,
  RepoMoveAvailableToHeldInput,
  RepoMoveAvailableToHeldResult,
  RepoMoveHeldResult,
  RepoMoveHeldToAvailableInput,
  RepoMoveHeldToCapturedInput,
} from '../contracts/funding-account.contracts';

/** Operates within the caller's transaction. The caller rolls back on INVARIANT_CORRUPT. */
export interface FundingAccountRepositoryPort {
  /** Locks the actor's account for the currency and returns the current version. */
  findLocked(input: RepoFindFundingAccountInput): Promise<Nullable<FundingAccount>>;
  /** Prefers the configured currency; an account in another currency proves a mismatch. */
  findForReserveLocked(input: RepoFindFundingAccountInput): Promise<Nullable<FundingAccount>>;
  create(input: RepoCreateFundingAccountInput): Promise<RepoCreateFundingAccountResult>;
  /** Call after fresh reserve receipt admission. Complete the receipt before commit. */
  moveAvailableToHeld(input: RepoMoveAvailableToHeldInput): Promise<RepoMoveAvailableToHeldResult>;
  /** Lock the origin receipt before the Order and account. The caller owns terminal admission and transition. */
  moveHeldToCaptured(input: RepoMoveHeldToCapturedInput): Promise<RepoMoveHeldResult>;
  /** Lock the origin receipt before the Order and account. The caller owns release or expiry admission and transition. */
  moveHeldToAvailable(input: RepoMoveHeldToAvailableInput): Promise<RepoMoveHeldResult>;
}
