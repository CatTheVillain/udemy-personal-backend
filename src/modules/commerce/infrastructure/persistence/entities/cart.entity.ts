import { Column, Entity, PrimaryColumn, Unique } from 'typeorm';

import type { EntityVersion, Uuid } from '../../../domain/commerce-receipt.types';

export interface CartRow {
  readonly id: Uuid;
  readonly actor_id: Uuid;
  readonly created_at: Date;
  readonly updated_at: Date;
  readonly version: EntityVersion;
}

/** Literal PostgreSQL row for the Commerce Cart. */
@Entity({ name: 'commerce_carts' })
@Unique('uq_commerce_carts_actor', ['actor_id'])
export class CartEntity implements CartRow {
  @PrimaryColumn({ type: 'uuid', primaryKeyConstraintName: 'pk_commerce_carts' })
  public readonly id!: Uuid;
  @Column({ type: 'uuid' })
  public readonly actor_id!: Uuid;
  @Column({ type: 'timestamptz' })
  public readonly created_at!: Date;
  @Column({ type: 'timestamptz' })
  public readonly updated_at!: Date;
  @Column({ type: 'integer' })
  public readonly version!: EntityVersion;
}
