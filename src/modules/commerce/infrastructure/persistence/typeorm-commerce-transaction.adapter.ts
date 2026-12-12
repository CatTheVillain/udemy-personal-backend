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
    return this.input.dataSource.transaction('READ COMMITTED', async (manager) => {
      const result = await work.execute(
        TypeOrmCommerceTransactionScopeFactory.withManager(manager),
      );
      await assertTransactionUsable(manager.query('SELECT 1'));
      return result;
    });
  }
}

async function assertTransactionUsable(query: Promise<unknown>): Promise<void> {
  try {
    await query;
  } catch {
    throw new CommerceTransactionCommitRejectedError();
  }
}

/** The callback returned, but its PostgreSQL transaction cannot commit. */
export class CommerceTransactionCommitRejectedError extends Error {
  public constructor() {
    super('Commerce transaction cannot commit.');
    this.name = 'CommerceTransactionCommitRejectedError';
  }
}
