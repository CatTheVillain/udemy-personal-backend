import type {
  RepoInsertOrderItemInput,
  RepoInsertOrderItemResult,
  RepoListLockedOrderItemsInput,
} from '../contracts/order-item.contracts';
import type { OrderItem } from '../../domain/order-item.types';

/** Stores immutable purchase facts and locks only the requested Order's items for recheck. */
export interface OrderItemRepositoryPort {
  insert(input: RepoInsertOrderItemInput): Promise<RepoInsertOrderItemResult>;
  listLocked(input: RepoListLockedOrderItemsInput): Promise<ReadonlyArray<OrderItem>>;
}
