import type {
  CatalogCommerceHistoricalOrderSnapshotsPort,
  CatalogCommerceSnapshotPort,
} from '../../../catalog/application/interfaces/catalog-commerce-snapshot.port';
import type { CatalogMediaBindingCapturePort } from '../../../catalog/application/interfaces/catalog-media-binding.ports';
import type { LearningCapturedAcquisitionPort } from '../../../learning/application/interfaces/learning-captured-acquisition.port';
import type { AttemptReservationRepositoryPort } from './attempt-reservation.repository.port';
import type { CartItemRepositoryPort } from './cart-item.repository.port';
import type { CartRepositoryPort } from './cart.repository.port';
import type { CommerceOutboxEventRepositoryPort } from './commerce-outbox-event.repository.port';
import type { CommerceReceiptRepositoryPort } from './commerce-receipt.repository.port';
import type { FundingAccountRepositoryPort } from './funding-account.repository.port';
import type { OrderItemRepositoryPort } from './order-item.repository.port';
import type { OrderRepositoryPort } from './order.repository.port';
import type { SettlementAttemptRepositoryPort } from './settlement-attempt.repository.port';
import type { SyntheticNotificationDeliveryRepositoryPort } from './synthetic-notification-delivery.repository.port';

/** The complete set of feature ports bound to one transaction manager. */
export interface CommerceTransactionScope {
  readonly fundingAccounts: FundingAccountRepositoryPort;
  readonly carts: CartRepositoryPort;
  readonly cartItems: CartItemRepositoryPort;
  readonly orders: OrderRepositoryPort;
  readonly orderItems: OrderItemRepositoryPort;
  readonly settlementAttempts: SettlementAttemptRepositoryPort;
  readonly attemptReservations: AttemptReservationRepositoryPort;
  readonly receipts: CommerceReceiptRepositoryPort;
  readonly outbox: CommerceOutboxEventRepositoryPort;
  readonly deliveries: SyntheticNotificationDeliveryRepositoryPort;
  readonly catalogCommerce: CatalogCommerceSnapshotPort;
  readonly historicalOrderSnapshots: CatalogCommerceHistoricalOrderSnapshotsPort;
  readonly learningGrants: LearningCapturedAcquisitionPort;
}

export interface CommerceCaptureTransactionScope extends CommerceTransactionScope {
  readonly catalogMediaBinding: CatalogMediaBindingCapturePort;
}

export interface CommerceTransactionWork<Result> {
  readonly capture?: false;
  /** Expiry selection and settlement must release their connections under contention. */
  readonly expiry?: true;
  execute(scope: CommerceTransactionScope): Promise<Result>;
}

export interface CommerceCaptureTransactionWork<Result> {
  readonly capture: true;
  execute(scope: CommerceCaptureTransactionScope): Promise<Result>;
}

/** Opens a sole transaction for a Commerce use case. */
export interface CommerceTransactionPort {
  run<Result>(work: CommerceTransactionWork<Result>): Promise<Result>;
}

/** Uses the same Commerce boundary with capture-only capabilities. */
export interface CommerceCaptureTransactionPort {
  run<Result>(work: CommerceCaptureTransactionWork<Result>): Promise<Result>;
}
