import type {
  RepoAddCartItemInput,
  RepoAddCartItemResult,
  RepoListLockedCartItemsInput,
  RepoRemoveCartItemInput,
  RepoRemoveCartItemResult,
} from '../contracts/cart-item.contracts';
import type { CartItem } from '../../domain/cart-item.types';

/** Trusted membership operations. The caller must hold the owning Cart row lock, including for an empty Cart. */
export interface CartItemRepositoryPort {
  add(input: RepoAddCartItemInput): Promise<RepoAddCartItemResult>;
  remove(input: RepoRemoveCartItemInput): Promise<RepoRemoveCartItemResult>;
  listLocked(input: RepoListLockedCartItemsInput): Promise<ReadonlyArray<CartItem>>;
}
