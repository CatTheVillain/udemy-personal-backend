import {
  CatalogRestriction,
  ResolveCatalogRestrictionInput,
} from '../contracts/catalog-restriction.contracts';

export interface CatalogRestrictionPort {
  /**
   * Called after Learning rechecks the server-derived actor's owned ACTIVE
   * enrollment with the same transaction manager. A non-null public reason
   * requires separately approved buyer-facing copy.
   */
  resolve(input: ResolveCatalogRestrictionInput): Promise<CatalogRestriction>;
}
