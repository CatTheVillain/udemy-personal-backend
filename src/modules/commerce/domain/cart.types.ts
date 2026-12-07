import type { EntityVersion, UtcInstant, Uuid } from './commerce-receipt.types';

/** The Cart that remains current for one actor, including after a successful clear. */
export interface Cart {
  readonly id: Uuid;
  readonly actorId: Uuid;
  readonly createdAt: UtcInstant;
  readonly updatedAt: UtcInstant;
  readonly version: EntityVersion;
}
