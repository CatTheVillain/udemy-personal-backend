import type { EntityVersion, Uuid } from '../../domain/commerce-receipt.types';
import type { Cart } from '../../domain/cart.types';

export interface RepoFindOrCreateCartInput {
  readonly actorId: Uuid;
}

export interface RepoLockCurrentCartInput {
  readonly actorId: Uuid;
}

export interface RepoClearCartInput {
  readonly cartId: Uuid;
  readonly expectedVersion: EntityVersion;
}

export interface RepoClearCartResultCleared {
  readonly kind: 'CLEARED';
  readonly cart: Cart;
}

export interface RepoClearCartResultMissing {
  readonly kind: 'MISSING';
}

export interface RepoClearCartResultVersionMismatch {
  readonly kind: 'VERSION_MISMATCH';
}

export type RepoClearCartResult =
  RepoClearCartResultCleared | RepoClearCartResultMissing | RepoClearCartResultVersionMismatch;
