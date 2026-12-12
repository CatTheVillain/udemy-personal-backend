import type { CommerceOrderRevisionLockHint } from '../../../catalog/application/contracts/catalog-commerce-snapshot.contracts';
import type { AttemptReservation } from '../../domain/attempt-reservation.types';
import type {
  FrozenTerminalProblem,
  FrozenTerminalSuccess,
  IdempotencyKey,
  Uuid,
} from '../../domain/commerce-receipt.types';
import type { FundingAccount } from '../../domain/funding-account.types';
import type { OrderItem } from '../../domain/order-item.types';
import type { Order } from '../../domain/order.types';
import type { SettlementAttempt } from '../../domain/settlement-attempt.types';
import type {
  CommerceCaptureTransactionPort,
  CommerceTransactionPort,
} from '../interfaces/commerce-transaction.port';
import type { Clock, IdFactory } from './provision-funding-account.contracts';

/** An owner-authorized terminal command; the authenticated session supplies actorId. */
export interface OrderTerminalInput {
  readonly actorId: Uuid;
  readonly orderId: Uuid;
  readonly idempotencyKey: IdempotencyKey;
}

export interface OrderTerminalSuccessResult {
  readonly kind: 'CAPTURED' | 'RELEASED' | 'REPLAYED';
  readonly payload: FrozenTerminalSuccess;
}

export interface OrderTerminalProblemResult {
  readonly kind: 'PROBLEM';
  readonly payload: FrozenTerminalProblem;
}

export type OrderTerminalResult = OrderTerminalSuccessResult | OrderTerminalProblemResult;
export type FrozenTerminalOutcome = FrozenTerminalSuccess | FrozenTerminalProblem;

export interface OrderTerminalPolicyDependencies {
  readonly clock: Clock;
  readonly ids: IdFactory;
}

export interface OrderTerminalDependencies extends OrderTerminalPolicyDependencies {
  readonly transactions: CommerceTransactionPort;
}

export interface CaptureOrderDependencies extends OrderTerminalPolicyDependencies {
  readonly transactions: CommerceCaptureTransactionPort;
}

/** The body of a fresh terminal operation after rechecking its persisted routing hint. */
export interface LockedTerminalOrder {
  readonly order: Order;
  readonly items: ReadonlyArray<OrderItem>;
  readonly revisions: ReadonlyArray<CommerceOrderRevisionLockHint>;
  readonly account: FundingAccount;
  readonly reservation: AttemptReservation;
  readonly attempt: SettlementAttempt;
}

export class CommerceTerminalInvariantError extends Error {
  public constructor() {
    super('Commerce terminal settlement invariant failed.');
    this.name = 'CommerceTerminalInvariantError';
  }
}

export class CommerceFreshCaptureRevokedInvariantError extends Error {
  public constructor() {
    super('Fresh capture cannot grant a revoked acquisition.');
    this.name = 'CommerceFreshCaptureRevokedInvariantError';
  }
}
