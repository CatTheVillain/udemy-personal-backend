import type { Nullable } from '#shared/types/absence.types';

import type {
  RepoClearCartInput,
  RepoClearCartResult,
  RepoFindOrCreateCartInput,
  RepoLockCurrentCartInput,
} from '../contracts/cart.contracts';
import type { Cart } from '../../domain/cart.types';

/** The actor lookup and clear run under the caller's transaction and retain the Cart header. */
export interface CartRepositoryPort {
  /** Requires READ COMMITTED so the conflict follow-up can see and lock the winner. */
  findOrCreateLocked(input: RepoFindOrCreateCartInput): Promise<Cart>;
  lockCurrent(input: RepoLockCurrentCartInput): Promise<Nullable<Cart>>;
  clear(input: RepoClearCartInput): Promise<RepoClearCartResult>;
}
