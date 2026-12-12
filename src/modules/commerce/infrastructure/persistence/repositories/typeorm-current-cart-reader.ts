import type { EntityManager } from 'typeorm';

import type {
  GetCurrentCartInput,
  GetCurrentCartResult,
} from '../../../application/contracts/current-cart.contracts';
import type { CurrentCartReaderPort } from '../../../application/interfaces/current-cart-reader.port';
import {
  CurrentCartPersistenceMapper,
  type CurrentCartRow,
} from '../mappers/current-cart.persistence-mapper';
import { CommerceTransactionQuery } from './commerce-transaction-query';

export class TypeOrmCurrentCartReader implements CurrentCartReaderPort {
  private readonly sql: CommerceTransactionQuery;
  private readonly mapper = new CurrentCartPersistenceMapper();

  public constructor(manager: EntityManager) {
    this.sql = new CommerceTransactionQuery(manager);
  }

  public async get(input: GetCurrentCartInput): Promise<GetCurrentCartResult> {
    const schema = this.sql.schema();
    const rows = await this.sql.query<CurrentCartRow[]>(
      `SELECT cart.id, cart.actor_id, cart.created_at, cart.updated_at, cart.version,
              item.id AS item_id, item.course_id, item.quantity, item.created_at AS item_created_at,
              item.updated_at AS item_updated_at, item.version AS item_version
       FROM ${schema}.commerce_carts AS cart
       LEFT JOIN ${schema}.commerce_cart_items AS item ON item.cart_id = cart.id
       WHERE cart.actor_id = $1
       ORDER BY item.course_id, item.id`,
      [input.actorId],
    );
    return this.mapper.toResult(rows);
  }
}
