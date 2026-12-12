import type { Nullable } from '#shared/types/absence.types';
import type { GetCurrentCartResult } from '../../../application/contracts/current-cart.contracts';
import type { CartItem } from '../../../domain/cart-item.types';
import type { EntityVersion, QuantityOne, Uuid } from '../../../domain/commerce-receipt.types';
import type { CartRow } from '../entities/cart.entity';
import { CartItemPersistenceMapper } from './cart-item.persistence-mapper';
import { CartPersistenceMapper } from './cart.persistence-mapper';
import { CommercePersistenceInvariantError } from './commerce-persistence-values';

export interface CurrentCartRow extends CartRow {
  readonly item_id: Nullable<Uuid>;
  readonly course_id: Nullable<Uuid>;
  readonly quantity: Nullable<QuantityOne>;
  readonly item_created_at: Nullable<Date>;
  readonly item_updated_at: Nullable<Date>;
  readonly item_version: Nullable<EntityVersion>;
}

/** Maps a left join while distinguishing a retained empty Cart from a missing Cart. */
export class CurrentCartPersistenceMapper {
  private readonly carts = new CartPersistenceMapper();
  private readonly cartItems = new CartItemPersistenceMapper();

  public toResult(rows: ReadonlyArray<CurrentCartRow>): GetCurrentCartResult {
    const first = rows[0];
    if (first === undefined) return { kind: 'CART_NOT_FOUND' };
    const items: CartItem[] = [];
    for (const row of rows) {
      if (row.item_id === null) continue;
      if (
        row.course_id === null ||
        row.quantity === null ||
        row.item_created_at === null ||
        row.item_updated_at === null ||
        row.item_version === null
      )
        throw new CommercePersistenceInvariantError();
      items.push(
        this.cartItems.toRecord({
          id: row.item_id,
          cart_id: row.id,
          course_id: row.course_id,
          quantity: row.quantity,
          created_at: row.item_created_at,
          updated_at: row.item_updated_at,
          version: row.item_version,
        }),
      );
    }
    return { kind: 'FOUND', cart: this.carts.toRecord(first), items };
  }
}
