import type { Nullable } from '#shared/types/absence.types';

import type {
  ActorScopedTerminalRoutingReadModel,
  RepoCreateOrderInput,
  RepoCreateOrderResult,
  RepoFindOrderInput,
  RepoReadActorScopedTerminalRoutingInput,
  RepoTransitionOrderInput,
  RepoTransitionOrderResult,
} from '../contracts/order.contracts';
import type { Order } from '../../domain/order.types';

/** Stores purchase headers and provides a nonlocking hint for the later locked terminal recheck. */
export interface OrderRepositoryPort {
  create(input: RepoCreateOrderInput): Promise<RepoCreateOrderResult>;
  findLocked(input: RepoFindOrderInput): Promise<Nullable<Order>>;
  /** Returns persisted identities only for the requested actor's Order. Recheck them under locks before settlement. */
  readActorScopedTerminalRouting(
    input: RepoReadActorScopedTerminalRoutingInput,
  ): Promise<Nullable<ActorScopedTerminalRoutingReadModel>>;
  transition(input: RepoTransitionOrderInput): Promise<RepoTransitionOrderResult>;
}
