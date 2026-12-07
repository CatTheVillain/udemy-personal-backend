import type { Uuid } from '../../domain/commerce-receipt.types';
import type { OrderItem } from '../../domain/order-item.types';

export interface RepoInsertOrderItemInput {
  readonly item: OrderItem;
}

export interface RepoListLockedOrderItemsInput {
  readonly orderId: Uuid;
}

export interface RepoInsertOrderItemResultInserted {
  readonly kind: 'INSERTED';
  readonly item: OrderItem;
}

export interface RepoInsertOrderItemResultDuplicate {
  readonly kind: 'DUPLICATE';
}

export type RepoInsertOrderItemResult =
  RepoInsertOrderItemResultInserted | RepoInsertOrderItemResultDuplicate;
