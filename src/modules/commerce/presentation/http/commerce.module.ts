import { randomUUID } from 'node:crypto';

import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { IdentityAuthModule } from '../../../identity/presentation/http/identity-auth.module';
import type { Clock } from '../../application/contracts/provision-funding-account.contracts';
import { COMMERCE_RESERVE_CLOCK } from '../../application/contracts/reserve-current-cart.contracts';
import { CurrentCart } from '../../application/services/current-cart';
import { ReserveCurrentCart } from '../../application/services/reserve-current-cart';
import { EnvironmentCommerceReserveConfiguration } from '../../infrastructure/config/environment-commerce-reserve.configuration';
import { TypeOrmCurrentCartReader } from '../../infrastructure/persistence/repositories/typeorm-current-cart-reader';
import { TypeOrmCommerceTransactionAdapter } from '../../infrastructure/persistence/typeorm-commerce-transaction.adapter';
import { CurrentCartController } from './controllers/current-cart.controller';
import {
  CommerceAuthenticatedCsrfGuard,
  CommerceAuthenticatedReadGuard,
} from './guards/commerce-authentication.guard';

@Module({
  imports: [IdentityAuthModule],
  controllers: [CurrentCartController],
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
  ],
})
export class CommerceModule {}
