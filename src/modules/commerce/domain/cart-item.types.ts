import type { EntityVersion, QuantityOne, UtcInstant, Uuid } from './commerce-receipt.types';

/** One requested course in a Cart, including a course that Catalog can no longer resolve. */
export interface CartItem {
  readonly id: Uuid;
  readonly cartId: Uuid;
  readonly courseId: Uuid;
  readonly quantity: QuantityOne;
  readonly createdAt: UtcInstant;
  readonly updatedAt: UtcInstant;
  readonly version: EntityVersion;
}
