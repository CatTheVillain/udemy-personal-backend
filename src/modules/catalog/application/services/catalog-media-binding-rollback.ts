import type { CatalogMediaBindingRollbackAttempt } from '../contracts/catalog-media-binding.contracts';

/** Carries a terminal attempt across the caller's rollback boundary. */
export class CatalogMediaBindingRollbackSentinel extends Error {
  public constructor(public readonly attempt: CatalogMediaBindingRollbackAttempt) {
    super(attempt.code);
  }
}

/** Invoke only after the caller's transaction has rejected and rolled back. */
export function mapCatalogMediaBindingRollback(error: unknown): CatalogMediaBindingRollbackAttempt {
  if (error instanceof CatalogMediaBindingRollbackSentinel) return error.attempt;
  throw error;
}
