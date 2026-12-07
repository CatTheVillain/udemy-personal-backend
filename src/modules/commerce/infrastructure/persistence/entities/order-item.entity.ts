import { Column, Entity, PrimaryColumn, Unique } from 'typeorm';

import type {
  CurrencyCode,
  MinorUnit,
  QuantityOne,
  Uuid,
} from '../../../domain/commerce-receipt.types';
import type { OrderItemPosition } from '../../../domain/order-item.types';

export interface OrderItemRow {
  readonly id: Uuid;
  readonly order_id: Uuid;
  readonly course_id: Uuid;
  readonly course_revision_id: Uuid;
  readonly unit_price_minor_units: MinorUnit;
  readonly currency_code: CurrencyCode;
  readonly quantity: QuantityOne;
  readonly line_total_minor_units: MinorUnit;
  readonly position: OrderItemPosition;
}

/** Literal PostgreSQL row for the Commerce OrderItem. */
@Entity({ name: 'commerce_order_items' })
@Unique('uq_commerce_order_items_order_course', ['order_id', 'course_id'])
export class OrderItemEntity implements OrderItemRow {
  @PrimaryColumn({ type: 'uuid', primaryKeyConstraintName: 'pk_commerce_order_items' })
  public readonly id!: Uuid;
  @Column({ type: 'uuid' })
  public readonly order_id!: Uuid;
  @Column({ type: 'uuid' })
  public readonly course_id!: Uuid;
  @Column({ type: 'uuid' })
  public readonly course_revision_id!: Uuid;
  @Column({ type: 'integer' })
  public readonly unit_price_minor_units!: MinorUnit;
  @Column({ type: 'text' })
  public readonly currency_code!: CurrencyCode;
  @Column({ type: 'integer' })
  public readonly quantity!: QuantityOne;
  @Column({ type: 'integer' })
  public readonly line_total_minor_units!: MinorUnit;
  @Column({ type: 'integer' })
  public readonly position!: OrderItemPosition;
}
