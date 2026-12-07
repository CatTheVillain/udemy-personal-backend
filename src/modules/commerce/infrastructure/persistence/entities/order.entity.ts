import { Column, Entity, PrimaryColumn } from 'typeorm';

import type {
  CurrencyCode,
  EntityVersion,
  MinorUnit,
  Uuid,
} from '../../../domain/commerce-receipt.types';
import type { OrderStatus } from '../../../domain/order.types';

export interface OrderRow {
  readonly id: Uuid;
  readonly actor_id: Uuid;
  readonly cart_id: Uuid;
  readonly currency_code: CurrencyCode;
  readonly total_minor_units: MinorUnit;
  readonly status: OrderStatus;
  readonly created_at: Date;
  readonly updated_at: Date;
  readonly version: EntityVersion;
}

/** Literal PostgreSQL row for the Commerce Order. */
@Entity({ name: 'commerce_orders' })
export class OrderEntity implements OrderRow {
  @PrimaryColumn({ type: 'uuid', primaryKeyConstraintName: 'pk_commerce_orders' })
  public readonly id!: Uuid;
  @Column({ type: 'uuid' })
  public readonly actor_id!: Uuid;
  @Column({ type: 'uuid' })
  public readonly cart_id!: Uuid;
  @Column({ type: 'text' })
  public readonly currency_code!: CurrencyCode;
  @Column({ type: 'integer' })
  public readonly total_minor_units!: MinorUnit;
  @Column({ type: 'text' })
  public readonly status!: OrderStatus;
  @Column({ type: 'timestamptz' })
  public readonly created_at!: Date;
  @Column({ type: 'timestamptz' })
  public readonly updated_at!: Date;
  @Column({ type: 'integer' })
  public readonly version!: EntityVersion;
}
