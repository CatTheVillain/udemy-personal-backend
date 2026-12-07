import type { EntityManager } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import type {
  RepoClearCartInput,
  RepoClearCartResult,
  RepoFindOrCreateCartInput,
  RepoLockCurrentCartInput,
} from '../../../application/contracts/cart.contracts';
import type { CartRepositoryPort } from '../../../application/interfaces/cart.repository.port';
import type { Cart } from '../../../domain/cart.types';
import type { CartRow } from '../entities/cart.entity';
import type { CartPersistenceMapper } from '../mappers/cart.persistence-mapper';
import { POSTGRES_INTEGER_MAX } from '../mappers/funding-account.persistence-mapper';
import { CommercePersistenceError, CommerceTransactionQuery } from './commerce-transaction-query';

/** Acquires the owning Cart lock used to serialize membership operations. */
export class TypeOrmCartRepository implements CartRepositoryPort {
  private readonly sql: CommerceTransactionQuery;

  public constructor(
    manager: EntityManager,
    private readonly mapper: CartPersistenceMapper,
  ) {
    this.sql = new CommerceTransactionQuery(manager);
  }

  /** The caller supplies a READ COMMITTED transaction. */
  public async findOrCreateLocked(input: RepoFindOrCreateCartInput): Promise<Cart> {
    const table = `${this.sql.transactionSchema()}.commerce_carts`;
    const [inserted] = await this.sql.query<CartRow[]>(
      `INSERT INTO ${table} (id, actor_id, created_at, updated_at, version)
       VALUES (gen_random_uuid(), $1, statement_timestamp(), statement_timestamp(), 0)
       ON CONFLICT (actor_id) DO NOTHING
       RETURNING *`,
      [input.actorId],
    );
    if (inserted !== undefined) return this.mapper.toRecord(inserted);
    // A fresh statement gets a snapshot that sees the committed conflict winner.
    const winner = await this.lockCurrent(input);
    if (winner === null) throw new CommercePersistenceError();
    return winner;
  }

  public async lockCurrent(input: RepoLockCurrentCartInput): Promise<Nullable<Cart>> {
    const table = `${this.sql.transactionSchema()}.commerce_carts`;
    const [row] = await this.sql.query<CartRow[]>(
      `SELECT * FROM ${table} WHERE actor_id = $1 FOR UPDATE`,
      [input.actorId],
    );
    return row === undefined ? null : this.mapper.toRecord(row);
  }

  public async clear(input: RepoClearCartInput): Promise<RepoClearCartResult> {
    const schema = this.sql.transactionSchema();
    const table = `${schema}.commerce_carts`;
    const [row] = await this.sql.query<CartRow[]>(
      `SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`,
      [input.cartId],
    );
    if (row === undefined) return { kind: 'MISSING' };
    const cart = this.mapper.toRecord(row);
    if (cart.version !== input.expectedVersion) return { kind: 'VERSION_MISMATCH' };
    if (cart.version === POSTGRES_INTEGER_MAX) throw new CommercePersistenceError();

    const updated = await this.sql.updateOne<CartRow>(
      `UPDATE ${table}
       SET updated_at = statement_timestamp(), version = version + 1
       WHERE id = $1 AND version = $2 AND version < $3
       RETURNING *`,
      [input.cartId, input.expectedVersion, POSTGRES_INTEGER_MAX],
    );
    await this.sql.query<unknown>(`DELETE FROM ${schema}.commerce_cart_items WHERE cart_id = $1`, [
      input.cartId,
    ]);
    return { kind: 'CLEARED', cart: this.mapper.toRecord(updated) };
  }
}
