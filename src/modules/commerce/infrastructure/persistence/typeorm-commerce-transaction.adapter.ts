import type { DataSource } from 'typeorm';

import type {
  CommerceTransactionPort,
  CommerceTransactionWork,
} from '../../application/interfaces/commerce-transaction.port';
import { TypeOrmCommerceTransactionScopeFactory } from './typeorm-commerce-transaction-scope.factory';

export interface TypeOrmCommerceTransactionAdapterInput {
  readonly dataSource: DataSource;
}

/** Opens exactly one TypeORM transaction for a Commerce use case. */
export class TypeOrmCommerceTransactionAdapter implements CommerceTransactionPort {
  public constructor(private readonly input: TypeOrmCommerceTransactionAdapterInput) {}

  public run<Result>(work: CommerceTransactionWork<Result>): Promise<Result> {
    return this.input.dataSource.transaction('READ COMMITTED', (manager) =>
      work.execute(TypeOrmCommerceTransactionScopeFactory.withManager(manager)),
    );
  }
}
