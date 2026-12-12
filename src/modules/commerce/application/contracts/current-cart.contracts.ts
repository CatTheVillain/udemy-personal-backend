import type { CartItem } from '../../domain/cart-item.types';
import type { Cart } from '../../domain/cart.types';
import type { Uuid } from '../../domain/commerce-receipt.types';

export interface GetCurrentCartInput {
  readonly actorId: Uuid;
}

export interface AddCartItemInput extends GetCurrentCartInput {
  readonly courseId: Uuid;
}

export interface RemoveCartItemInput extends GetCurrentCartInput {
  readonly courseId: Uuid;
}

export interface CurrentCartContents {
  readonly cart: Cart;
  readonly items: ReadonlyArray<CartItem>;
}

export interface GetCurrentCartResultFound extends CurrentCartContents {
  readonly kind: 'FOUND';
}

export interface AddCartItemResultAdded extends CurrentCartContents {
  readonly kind: 'ADDED';
}

export interface CartNotFound {
  readonly kind: 'CART_NOT_FOUND';
}

export interface CartItemExists {
  readonly kind: 'CART_ITEM_EXISTS';
}

export type GetCurrentCartResult = GetCurrentCartResultFound | CartNotFound;
export type AddCartItemResult = AddCartItemResultAdded | CartItemExists;
export type RemoveCartItemResult = 'REMOVED' | 'CART_NOT_FOUND' | 'CART_ITEM_NOT_FOUND';
