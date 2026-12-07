import type { CurrencyCode, MinorUnit, QuantityOne, Uuid } from './commerce-receipt.types';

export type OrderItemPosition = number;

/** Immutable purchase snapshot for the exact Catalog course revision acquired. */
export interface OrderItem {
  readonly id: Uuid;
  readonly orderId: Uuid;
  readonly courseId: Uuid;
  readonly courseRevisionId: Uuid;
  readonly unitPriceMinorUnits: MinorUnit;
  readonly currencyCode: CurrencyCode;
  readonly quantity: QuantityOne;
  readonly lineTotalMinorUnits: MinorUnit;
  readonly position: OrderItemPosition;
}
