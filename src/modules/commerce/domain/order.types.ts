import type {
  CurrencyCode,
  EntityVersion,
  MinorUnit,
  UtcInstant,
  Uuid,
} from './commerce-receipt.types';

export type OrderStatus = 'RESERVED' | 'CAPTURED' | 'RELEASED' | 'EXPIRED';

/** Purchase header with the original actor, currency and total. */
export interface Order {
  readonly id: Uuid;
  readonly actorId: Uuid;
  readonly cartId: Uuid;
  readonly currencyCode: CurrencyCode;
  readonly totalMinorUnits: MinorUnit;
  readonly status: OrderStatus;
  readonly createdAt: UtcInstant;
  readonly updatedAt: UtcInstant;
  readonly version: EntityVersion;
}
