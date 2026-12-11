import type { Nullable } from '#shared/types/absence.types';

import type { MediaContentKind } from './media-source.contracts';

export interface MediaCatalogBindingBatchEntry {
  readonly stableLessonId: string;
  readonly contentProvenanceId: Nullable<string>;
}

export interface MediaCatalogBindingBatchRequest {
  readonly entries: readonly MediaCatalogBindingBatchEntry[];
}

export interface MediaCatalogReadyBinding {
  readonly kind: 'READY';
  readonly stableLessonId: string;
  readonly contentProvenanceId: string;
  readonly contentRef: string;
  readonly lessonContentVersion: number;
  readonly contentKind: MediaContentKind;
}

export type MediaCatalogBindingObservation =
  | MediaCatalogReadyBinding
  | { readonly kind: 'ABSENT'; readonly stableLessonId: string; readonly contentProvenanceId: null }
  | {
      readonly kind: 'NOT_READY' | 'TYPE_MISMATCH';
      readonly stableLessonId: string;
      readonly contentProvenanceId: string;
    };

export type MediaCatalogBindingBatchResult =
  | { readonly kind: 'RESOLVED'; readonly observations: readonly MediaCatalogBindingObservation[] }
  | { readonly kind: 'UNAVAILABLE' };

export interface MediaCatalogBindingBridge {
  resolveBatch(request: MediaCatalogBindingBatchRequest): Promise<MediaCatalogBindingBatchResult>;
}

export type MediaCatalogBindingConstructResult =
  | { readonly kind: 'CONSTRUCTED'; readonly bridge: MediaCatalogBindingBridge }
  | { readonly kind: 'DEPENDENCY_BLOCKED' | 'UNAVAILABLE' };
