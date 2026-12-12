import type { DataSource } from 'typeorm';

import type {
  CommerceCaptureTransactionPort,
  CommerceCaptureTransactionWork,
  CommerceTransactionPort,
  CommerceTransactionWork,
} from '../../application/interfaces/commerce-transaction.port';
import { TypeOrmCommerceTransactionScopeFactory } from './typeorm-commerce-transaction-scope.factory';

export interface TypeOrmCommerceTransactionAdapterInput {
  readonly dataSource: DataSource;
}

/** Opens exactly one TypeORM transaction for a Commerce use case. */
export class TypeOrmCommerceTransactionAdapter
  implements CommerceTransactionPort, CommerceCaptureTransactionPort
{
  public constructor(private readonly input: TypeOrmCommerceTransactionAdapterInput) {}

  public run<Result>(
    work: CommerceTransactionWork<Result> | CommerceCaptureTransactionWork<Result>,
  ): Promise<Result> {
    return this.input.dataSource.transaction('READ COMMITTED', async (manager) => {
      if (work.capture === true || work.expiry === true) {
        // A database timeout rejects the waiting statement and keeps the caller on its rollback path.
        await manager.query("SET LOCAL lock_timeout = '3s'");
      }
      const result =
        work.capture === true
          ? await work.execute(TypeOrmCommerceTransactionScopeFactory.withCaptureManager(manager))
          : await work.execute(TypeOrmCommerceTransactionScopeFactory.withManager(manager));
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
