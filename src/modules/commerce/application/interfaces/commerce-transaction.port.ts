import type {
  CatalogCommerceHistoricalOrderSnapshotsPort,
  CatalogCommerceSnapshotPort,
} from '../../../catalog/application/interfaces/catalog-commerce-snapshot.port';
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

export interface CommerceTransactionWork<Result> {
  execute(scope: CommerceTransactionScope): Promise<Result>;
}

/** Opens a sole transaction for a Commerce use case. */
export interface CommerceTransactionPort {
  run<Result>(work: CommerceTransactionWork<Result>): Promise<Result>;
}
