import { Column, Entity, PrimaryColumn, Unique } from 'typeorm';

import type { EntityVersion, QuantityOne, Uuid } from '../../../domain/commerce-receipt.types';

export interface CartItemRow {
  readonly id: Uuid;
  readonly cart_id: Uuid;
  readonly course_id: Uuid;
  readonly quantity: QuantityOne;
  readonly created_at: Date;
  readonly updated_at: Date;
  readonly version: EntityVersion;
}

/** Literal PostgreSQL row for the Commerce CartItem. */
@Entity({ name: 'commerce_cart_items' })
@Unique('uq_commerce_cart_items_cart_course', ['cart_id', 'course_id'])
export class CartItemEntity implements CartItemRow {
  @PrimaryColumn({ type: 'uuid', primaryKeyConstraintName: 'pk_commerce_cart_items' })
  public readonly id!: Uuid;
  @Column({ type: 'uuid' })
  public readonly cart_id!: Uuid;
  @Column({ type: 'uuid' })
  public readonly course_id!: Uuid;
  @Column({ type: 'integer' })
  public readonly quantity!: QuantityOne;
  @Column({ type: 'timestamptz' })
  public readonly created_at!: Date;
  @Column({ type: 'timestamptz' })
  public readonly updated_at!: Date;
  @Column({ type: 'integer' })
  public readonly version!: EntityVersion;
}
