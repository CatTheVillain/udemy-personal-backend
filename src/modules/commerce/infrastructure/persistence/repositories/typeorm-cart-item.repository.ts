import type { EntityManager } from 'typeorm';

import type {
  RepoAddCartItemInput,
  RepoAddCartItemResult,
  RepoListLockedCartItemsInput,
  RepoRemoveCartItemInput,
  RepoRemoveCartItemResult,
} from '../../../application/contracts/cart-item.contracts';
import type { CartItemRepositoryPort } from '../../../application/interfaces/cart-item.repository.port';
import type { CartItem } from '../../../domain/cart-item.types';
import type { CartItemRow } from '../entities/cart-item.entity';
import type { CartItemPersistenceMapper } from '../mappers/cart-item.persistence-mapper';
import { CommerceTransactionQuery } from './commerce-transaction-query';

type CartItemDeleteResult = [unknown[], number];

/** The caller holds the owning Cart row lock before any membership operation. */
export class TypeOrmCartItemRepository implements CartItemRepositoryPort {
  private readonly sql: CommerceTransactionQuery;

  public constructor(
    manager: EntityManager,
    private readonly mapper: CartItemPersistenceMapper,
  ) {
    this.sql = new CommerceTransactionQuery(manager);
  }

  public async add(input: RepoAddCartItemInput): Promise<RepoAddCartItemResult> {
    const table = `${this.sql.transactionSchema()}.commerce_cart_items`;
    const [row] = await this.sql.query<CartItemRow[]>(
      `INSERT INTO ${table} (id, cart_id, course_id, quantity, created_at, updated_at, version)
       VALUES (gen_random_uuid(), $1, $2, 1, statement_timestamp(), statement_timestamp(), 0)
       ON CONFLICT (cart_id, course_id) DO NOTHING
       RETURNING *`,
      [input.cartId, input.courseId],
    );
    return row === undefined
      ? { kind: 'DUPLICATE' }
      : { kind: 'ADDED', item: this.mapper.toRecord(row) };
  }

  public async remove(input: RepoRemoveCartItemInput): Promise<RepoRemoveCartItemResult> {
    const table = `${this.sql.transactionSchema()}.commerce_cart_items`;
    const [, affected] = await this.sql.query<CartItemDeleteResult>(
      `DELETE FROM ${table} WHERE cart_id = $1 AND course_id = $2`,
      [input.cartId, input.courseId],
    );
    return affected === 0 ? { kind: 'MISSING' } : { kind: 'REMOVED' };
  }

  public async listLocked(input: RepoListLockedCartItemsInput): Promise<ReadonlyArray<CartItem>> {
    const table = `${this.sql.transactionSchema()}.commerce_cart_items`;
    const rows = await this.sql.query<CartItemRow[]>(
      `SELECT * FROM ${table} WHERE cart_id = $1 ORDER BY course_id, id FOR UPDATE`,
      [input.cartId],
    );
    return rows.map((row) => this.mapper.toRecord(row));
  }
}
