import type { Nullable } from '#shared/types/absence.types';

import type {
  CatalogMediaBindingPreparationAttempt,
  CatalogMediaBindingPreparationCursor,
  CatalogMediaBindingPreparationDiscoveryCursor,
  CatalogMediaBindingPreparationDiscoveryPage,
  CatalogMediaBindingPreparationFailure,
  CatalogMediaBindingPreparationHint,
  CatalogMediaBindingPreparationIdentity,
  CatalogMediaBindingPreparationLockedContext,
} from '../contracts/catalog-media-binding-preparation.contracts';

export interface CatalogMediaBindingPreparationPort {
  findDiscoveryUpperBound(): Promise<Nullable<CatalogMediaBindingPreparationDiscoveryCursor>>;
  scanUnreceipted(
    after: Nullable<CatalogMediaBindingPreparationDiscoveryCursor>,
    through: CatalogMediaBindingPreparationDiscoveryCursor,
  ): Promise<CatalogMediaBindingPreparationDiscoveryPage>;
  materialize(identity: CatalogMediaBindingPreparationIdentity): Promise<void>;
  findDueUpperBound(): Promise<Nullable<CatalogMediaBindingPreparationCursor>>;
  findDue(
    after: Nullable<CatalogMediaBindingPreparationCursor>,
    through: Nullable<CatalogMediaBindingPreparationCursor>,
  ): Promise<readonly CatalogMediaBindingPreparationHint[]>;
  attempt(hint: CatalogMediaBindingPreparationHint): Promise<CatalogMediaBindingPreparationAttempt>;
  recordFailure(failure: CatalogMediaBindingPreparationFailure): Promise<void>;
}

/** Describes exact eligible facts after the caller locks Course and the due receipt. */
export interface CatalogMediaBindingPreparationSourcePort {
  lockPreparationContext(
    identity: CatalogMediaBindingPreparationIdentity,
  ): Promise<CatalogMediaBindingPreparationLockedContext>;
}
