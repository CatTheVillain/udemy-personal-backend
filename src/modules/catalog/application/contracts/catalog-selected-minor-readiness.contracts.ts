import type { CatalogMediaBindingFound } from './catalog-media-binding.contracts';
import type { MediaContentKind } from '../../../media/application/contracts/media-source.contracts';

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

/** Private companion to the P7-compatible readiness projection. */
export type CatalogSelectedMinorAttestedReadinessResult =
  | {
      readonly kind: 'READY';
      readonly expectedBinding:
        | { readonly kind: 'ABSENT' }
        | {
            readonly kind: 'FOUND';
            readonly contentProvenanceId: string;
            readonly contentRef: string;
            readonly lessonContentVersion: number;
            readonly contentKind: MediaContentKind;
          };
    }
  | { readonly kind: 'NOT_READY' };

/** Private Catalog read for an already authorized and locked Learning selection. */
export interface CatalogSelectedMinorReadiness {
  resolve(
    input: ResolveCatalogSelectedMinorReadinessInput,
  ): Promise<CatalogSelectedMinorReadinessResult>;
}

/** Private exact attestation for trusted server-side descriptor construction. */
export interface CatalogSelectedMinorAttestedReadiness {
  resolveAttestedExact(
    input: ResolveCatalogSelectedMinorReadinessInput,
  ): Promise<CatalogSelectedMinorAttestedReadinessResult>;
}
