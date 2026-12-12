import { randomUUID } from 'node:crypto';

import { Module } from '@nestjs/common';
import pino from 'pino';
import { DataSource } from 'typeorm';

import { createPinoHttpOptions } from '#shared/logging/pino-http-options';
import { IdentityAuthModule } from '../../../identity/presentation/http/identity-auth.module';
import type { Clock } from '../../application/contracts/provision-funding-account.contracts';
import { COMMERCE_RESERVE_CLOCK } from '../../application/contracts/reserve-current-cart.contracts';
import { CaptureOrderUseCase } from '../../application/services/capture-order';
import { CurrentCart } from '../../application/services/current-cart';
import { DispatchCommerceOutboxUseCase } from '../../application/services/dispatch-commerce-outbox';
import { PersistedSyntheticNotificationSink } from '../../application/services/persisted-synthetic-notification-sink';
import { ReconcileExpiredReservationsUseCase } from '../../application/services/reconcile-expired-reservations';
import { ReleaseOrderUseCase } from '../../application/services/release-order';
import { ReserveCurrentCart } from '../../application/services/reserve-current-cart';
import { EnvironmentCommerceReserveConfiguration } from '../../infrastructure/config/environment-commerce-reserve.configuration';
import { CommerceBackgroundWorker } from '../../infrastructure/jobs/commerce-background-worker';
import { TypeOrmCurrentCartReader } from '../../infrastructure/persistence/repositories/typeorm-current-cart-reader';
import { TypeOrmCommerceOutboxDispatchTransactionAdapter } from '../../infrastructure/persistence/typeorm-commerce-outbox-dispatch-transaction.adapter';
import { TypeOrmCommerceTransactionAdapter } from '../../infrastructure/persistence/typeorm-commerce-transaction.adapter';
import { CurrentCartController } from './controllers/current-cart.controller';
import { OrderTerminalController } from './controllers/order-terminal.controller';
import {
  CommerceAuthenticatedCsrfGuard,
  CommerceAuthenticatedReadGuard,
} from './guards/commerce-authentication.guard';

@Module({
  imports: [IdentityAuthModule],
  controllers: [CurrentCartController, OrderTerminalController],
  providers: [
    CommerceAuthenticatedReadGuard,
    CommerceAuthenticatedCsrfGuard,
    EnvironmentCommerceReserveConfiguration,
    {
      provide: COMMERCE_RESERVE_CLOCK,
      useValue: { now: (): string => new Date().toISOString() } satisfies Clock,
    },
    {
      provide: TypeOrmCommerceTransactionAdapter,
      useFactory: (dataSource: DataSource): TypeOrmCommerceTransactionAdapter =>
        new TypeOrmCommerceTransactionAdapter({ dataSource }),
      inject: [DataSource],
    },
    {
      provide: CurrentCart,
      useFactory: (
        dataSource: DataSource,
        transactions: TypeOrmCommerceTransactionAdapter,
      ): CurrentCart =>
        new CurrentCart(new TypeOrmCurrentCartReader(dataSource.manager), transactions),
      inject: [DataSource, TypeOrmCommerceTransactionAdapter],
    },
    {
      provide: ReserveCurrentCart,
      useFactory: (
        transactions: TypeOrmCommerceTransactionAdapter,
        clock: Clock,
        configuration: EnvironmentCommerceReserveConfiguration,
      ): ReserveCurrentCart =>
        new ReserveCurrentCart({ transactions, clock, ids: { create: randomUUID }, configuration }),
      inject: [
        TypeOrmCommerceTransactionAdapter,
        COMMERCE_RESERVE_CLOCK,
        EnvironmentCommerceReserveConfiguration,
      ],
    },
    {
      provide: CaptureOrderUseCase,
      useFactory: (
        transactions: TypeOrmCommerceTransactionAdapter,
        clock: Clock,
      ): CaptureOrderUseCase =>
        new CaptureOrderUseCase({ transactions, clock, ids: { create: randomUUID } }),
      inject: [TypeOrmCommerceTransactionAdapter, COMMERCE_RESERVE_CLOCK],
    },
    {
      provide: ReleaseOrderUseCase,
      useFactory: (
        transactions: TypeOrmCommerceTransactionAdapter,
        clock: Clock,
      ): ReleaseOrderUseCase =>
        new ReleaseOrderUseCase({ transactions, clock, ids: { create: randomUUID } }),
      inject: [TypeOrmCommerceTransactionAdapter, COMMERCE_RESERVE_CLOCK],
    },
    {
      provide: ReconcileExpiredReservationsUseCase,
      useFactory: (
        transactions: TypeOrmCommerceTransactionAdapter,
        clock: Clock,
      ): ReconcileExpiredReservationsUseCase =>
        new ReconcileExpiredReservationsUseCase({ transactions, clock }),
      inject: [TypeOrmCommerceTransactionAdapter, COMMERCE_RESERVE_CLOCK],
    },
    {
      provide: DispatchCommerceOutboxUseCase,
      useFactory: (dataSource: DataSource): DispatchCommerceOutboxUseCase =>
        new DispatchCommerceOutboxUseCase({
          transactions: new TypeOrmCommerceOutboxDispatchTransactionAdapter({ dataSource }),
          sink: new PersistedSyntheticNotificationSink({ create: randomUUID }),
          ids: { create: randomUUID },
        }),
      inject: [DataSource],
    },
    {
      provide: CommerceBackgroundWorker,
      useFactory: (
        reconciliation: ReconcileExpiredReservationsUseCase,
        dispatcher: DispatchCommerceOutboxUseCase,
        clock: Clock,
      ): CommerceBackgroundWorker =>
        new CommerceBackgroundWorker({
          reconciliation,
          dispatcher,
          clock,
          logger: pino(createPinoHttpOptions()),
        }),
      inject: [
        ReconcileExpiredReservationsUseCase,
        DispatchCommerceOutboxUseCase,
        COMMERCE_RESERVE_CLOCK,
      ],
    },
  ],
  exports: [CommerceBackgroundWorker],
})
export class CommerceModule {}
