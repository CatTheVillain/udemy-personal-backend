import type { Uuid } from '../../domain/commerce-receipt.types';
import type { CartItem } from '../../domain/cart-item.types';

export interface RepoAddCartItemInput {
  readonly cartId: Uuid;
  readonly courseId: Uuid;
}

export interface RepoRemoveCartItemInput {
  readonly cartId: Uuid;
  readonly courseId: Uuid;
}

export interface RepoListLockedCartItemsInput {
  readonly cartId: Uuid;
}

export interface RepoAddCartItemResultAdded {
  readonly kind: 'ADDED';
  readonly item: CartItem;
}

export interface RepoAddCartItemResultDuplicate {
  readonly kind: 'DUPLICATE';
}

export type RepoAddCartItemResult = RepoAddCartItemResultAdded | RepoAddCartItemResultDuplicate;

export interface RepoRemoveCartItemResultRemoved {
  readonly kind: 'REMOVED';
}

export interface RepoRemoveCartItemResultMissing {
  readonly kind: 'MISSING';
}

export type RepoRemoveCartItemResult =
  RepoRemoveCartItemResultRemoved | RepoRemoveCartItemResultMissing;
