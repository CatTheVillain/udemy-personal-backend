import type { EntityManager } from 'typeorm';

/** Safe error for an unexpected Commerce database or transaction failure. */
export class CommercePersistenceError extends Error {
  public constructor(message = 'Commerce persistence failed.') {
    super(message);
    this.name = 'CommercePersistenceError';
  }
}

type CommerceUpdateResult<Row> = [Row[], number];

/** Executes parameterized statements through the supplied manager. */
export class CommerceTransactionQuery {
  public constructor(private readonly manager: EntityManager) {}

  public schema(): string {
    const options = this.manager.connection.options;
    if (options.type !== 'postgres' || options.schema === undefined) {
      throw new CommercePersistenceError('Commerce persistence requires a PostgreSQL schema.');
    }
    return `"${options.schema.replaceAll('"', '""')}"`;
  }

  public transactionSchema(): string {
    const runner = this.manager.queryRunner;
    if (runner === undefined || runner.isReleased || !runner.isTransactionActive) {
      throw new CommercePersistenceError(
        'Commerce persistence requires an active transaction manager.',
      );
    }
    return this.schema();
  }

  public async query<Result>(sql: string, parameters: unknown[]): Promise<Result> {
    try {
      return await this.manager.query<Result>(sql, parameters);
    } catch {
      throw new CommercePersistenceError();
    }
  }

  public async updateOne<Row>(sql: string, parameters: unknown[]): Promise<Row> {
    // The PostgreSQL runner returns both the RETURNING rows and affected count for UPDATE.
    const [rows, affected] = await this.query<CommerceUpdateResult<Row>>(sql, parameters);
    const row = rows[0];
    if (affected !== 1 || rows.length !== 1 || row === undefined) {
      throw new CommercePersistenceError();
    }
    return row;
  }
}
