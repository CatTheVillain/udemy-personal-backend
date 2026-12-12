import type { CommerceOrderRevisionLockHint } from '../../../catalog/application/contracts/catalog-commerce-snapshot.contracts';
import type { EntityVersion, UtcInstant, Uuid } from '../../domain/commerce-receipt.types';
import type { Order, OrderStatus } from '../../domain/order.types';

/** Persisted lock hints for an actor-owned Order. */
export interface ActorScopedTerminalRoutingReadModel {
  readonly orderId: Uuid;
  readonly actorId: Uuid;
  readonly attemptId: Uuid;
  readonly reservationId: Uuid;
  readonly accountId: Uuid;
  readonly originReceiptId: Uuid;
  readonly immutableOrderItems: ReadonlyArray<CommerceOrderRevisionLockHint>;
  readonly orderItemIds?: ReadonlyArray<Uuid>;
}

export interface RepoCreateOrderInput {
  readonly order: Order;
}

export interface RepoFindOrderInput {
  readonly orderId: Uuid;
}

export interface RepoReadActorScopedTerminalRoutingInput {
  readonly orderId: Uuid;
  readonly actorId: Uuid;
  /** Terminal commands recheck the persisted acquisition identities as well as revisions. */
  readonly includeOrderItemIds?: boolean;
}

export interface RepoTransitionOrderInput {
  readonly orderId: Uuid;
  readonly fromState: OrderStatus;
  readonly toState: OrderStatus;
  readonly at: UtcInstant;
  readonly expectedVersion: EntityVersion;
}

export interface RepoCreateOrderResultCreated {
  readonly kind: 'CREATED';
  readonly order: Order;
}

export interface RepoCreateOrderResultDuplicate {
  readonly kind: 'DUPLICATE';
}

export type RepoCreateOrderResult = RepoCreateOrderResultCreated | RepoCreateOrderResultDuplicate;

export interface RepoTransitionOrderResultTransitioned {
  readonly kind: 'TRANSITIONED';
  readonly order: Order;
}

export interface RepoTransitionOrderResultMissing {
  readonly kind: 'MISSING';
}

export interface RepoTransitionOrderResultIllegalState {
  readonly kind: 'ILLEGAL_STATE';
}

export interface RepoTransitionOrderResultVersionMismatch {
  readonly kind: 'VERSION_MISMATCH';
}

export type RepoTransitionOrderResult =
  | RepoTransitionOrderResultTransitioned
  | RepoTransitionOrderResultMissing
  | RepoTransitionOrderResultIllegalState
  | RepoTransitionOrderResultVersionMismatch;
