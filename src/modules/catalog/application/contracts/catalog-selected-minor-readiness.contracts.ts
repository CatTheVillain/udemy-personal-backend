import type { CatalogMediaBindingFound } from './catalog-media-binding.contracts';

export interface ResolveCatalogSelectedMinorReadinessInput {
  readonly acquiredCourseRevisionId: string;
  readonly effectiveCourseRevisionId: string;
  readonly stableLessonId: string;
}

export type CatalogSelectedMinorExactBinding =
  CatalogMediaBindingFound | { readonly kind: 'ABSENT' };

export type CatalogSelectedMinorReadinessResult =
  | { readonly kind: 'READY'; readonly expectedBinding: CatalogSelectedMinorExactBinding }
  | { readonly kind: 'NOT_READY' };

/** Private Catalog read for an already authorized and locked Learning selection. */
export interface CatalogSelectedMinorReadiness {
  resolve(
    input: ResolveCatalogSelectedMinorReadinessInput,
  ): Promise<CatalogSelectedMinorReadinessResult>;
}
