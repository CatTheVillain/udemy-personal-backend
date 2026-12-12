import type { EntityManager } from 'typeorm';

import type { Optional } from '#shared/types/absence.types';
import type {
  CommerceCaptureTransactionScope,
  CommerceTransactionScope,
} from '../../application/interfaces/commerce-transaction.port';
import { TypeOrmCatalogCommerceSnapshotFactory } from '../../../catalog/infrastructure/persistence/typeorm-catalog-commerce-snapshot.factory';
import type { CatalogMediaBindingCapturePort } from '../../../catalog/application/interfaces/catalog-media-binding.ports';
import { TypeOrmCatalogMediaBindingFactory } from '../../../catalog/infrastructure/persistence/typeorm-catalog-media-binding.factory';
import type { LearningCapturedAcquisitionPort } from '../../../learning/application/interfaces/learning-captured-acquisition.port';
import { LearningCapturedAcquisitionScopeFactory } from '../../../learning/infrastructure/persistence/learning-captured-acquisition-scope.factory';
import { AttemptReservationPersistenceMapper } from './mappers/attempt-reservation.persistence-mapper';
import { CartItemPersistenceMapper } from './mappers/cart-item.persistence-mapper';
import { CartPersistenceMapper } from './mappers/cart.persistence-mapper';
import { CommerceOutboxEventPersistenceMapper } from './mappers/commerce-outbox-event.persistence-mapper';
import { CommerceReceiptPersistenceMapper } from './mappers/commerce-receipt.persistence-mapper';
import { FundingAccountPersistenceMapper } from './mappers/funding-account.persistence-mapper';
import { OrderItemPersistenceMapper } from './mappers/order-item.persistence-mapper';
import { OrderPersistenceMapper } from './mappers/order.persistence-mapper';
import { SettlementAttemptPersistenceMapper } from './mappers/settlement-attempt.persistence-mapper';
import { SyntheticNotificationDeliveryPersistenceMapper } from './mappers/synthetic-notification-delivery.persistence-mapper';
import { TypeOrmAttemptReservationRepository } from './repositories/typeorm-attempt-reservation.repository';
import { TypeOrmCartItemRepository } from './repositories/typeorm-cart-item.repository';
import { TypeOrmCartRepository } from './repositories/typeorm-cart.repository';
import { TypeOrmCommerceOutboxEventRepository } from './repositories/typeorm-commerce-outbox-event.repository';
import { TypeOrmCommerceReceiptRepository } from './repositories/typeorm-commerce-receipt.repository';
import { TypeOrmFundingAccountRepository } from './repositories/typeorm-funding-account.repository';
import { TypeOrmOrderItemRepository } from './repositories/typeorm-order-item.repository';
import { TypeOrmOrderRepository } from './repositories/typeorm-order.repository';
import { TypeOrmSettlementAttemptRepository } from './repositories/typeorm-settlement-attempt.repository';
import { TypeOrmSyntheticNotificationDeliveryRepository } from './repositories/typeorm-synthetic-notification-delivery.repository';

/** Creates Commerce, Catalog, and Learning ports over one already-active caller transaction. */
export class TypeOrmCommerceTransactionScopeFactory {
  public static withManager(manager: EntityManager): CommerceTransactionScope {
    requireActiveTransaction(manager);
    const catalogCommerce = TypeOrmCatalogCommerceSnapshotFactory.withManager(manager);
    let learning: Optional<LearningCapturedAcquisitionPort>;
    return {
      fundingAccounts: new TypeOrmFundingAccountRepository(
        manager,
        new FundingAccountPersistenceMapper(),
      ),
      carts: new TypeOrmCartRepository(manager, new CartPersistenceMapper()),
      cartItems: new TypeOrmCartItemRepository(manager, new CartItemPersistenceMapper()),
      orders: new TypeOrmOrderRepository(manager, new OrderPersistenceMapper()),
      orderItems: new TypeOrmOrderItemRepository(manager, new OrderItemPersistenceMapper()),
      settlementAttempts: new TypeOrmSettlementAttemptRepository(
        manager,
        new SettlementAttemptPersistenceMapper(),
      ),
      attemptReservations: new TypeOrmAttemptReservationRepository(
        manager,
        new AttemptReservationPersistenceMapper(),
      ),
      receipts: new TypeOrmCommerceReceiptRepository(
        manager,
        new CommerceReceiptPersistenceMapper(),
      ),
      outbox: new TypeOrmCommerceOutboxEventRepository(
        manager,
        new CommerceOutboxEventPersistenceMapper(),
      ),
      deliveries: new TypeOrmSyntheticNotificationDeliveryRepository(
        manager,
        new SyntheticNotificationDeliveryPersistenceMapper(),
      ),
      catalogCommerce: catalogCommerce.snapshots,
      historicalOrderSnapshots: catalogCommerce.historicalOrderSnapshots,
      learningGrants: {
        grantCapturedAcquisition: (input) => {
          learning ??= LearningCapturedAcquisitionScopeFactory.withManager({ manager }).scope
            .grantCapturedAcquisition;
          return learning.grantCapturedAcquisition(input);
        },
      },
    };
  }

  /** Adds the lazy Catalog seal capability to the caller's one active manager. */
  public static withCaptureManager(manager: EntityManager): CommerceCaptureTransactionScope {
    const scope = this.withManager(manager);
    let capturePort: Optional<CatalogMediaBindingCapturePort>;
    return {
      ...scope,
      catalogMediaBinding: {
        sealForAcquisition: (input) => {
          capturePort ??= TypeOrmCatalogMediaBindingFactory.withManager(manager).sealService;
          return capturePort.sealForAcquisition(input);
        },
      },
    };
  }
}

function requireActiveTransaction(manager: EntityManager): void {
  const runner = manager.queryRunner;
  if (runner === undefined || runner.isReleased || !runner.isTransactionActive) {
    throw new CommerceTransactionScopeUnavailableError();
  }
}

export class CommerceTransactionScopeUnavailableError extends Error {
  public constructor() {
    super('Commerce transaction scope requires an active caller transaction.');
    this.name = 'CommerceTransactionScopeUnavailableError';
  }
}
