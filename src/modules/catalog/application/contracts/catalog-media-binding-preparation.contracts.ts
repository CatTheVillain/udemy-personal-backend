import type { Nullable } from '#shared/types/absence.types';

import type { MediaContentKind } from '../../../media/application/contracts/media-source.contracts';
import type {
  CatalogMediaBindingMember,
  CatalogMediaBindingSealContext,
  CatalogMediaBindingSealRow,
  InsertCatalogMediaBindingRow,
} from './catalog-media-binding.contracts';

export const CATALOG_MEDIA_BINDING_PREPARATION_ABI = 'CMB-P7-PREP/v1';
export const CATALOG_MEDIA_BINDING_PREPARATION_DISCOVERY_LIMIT = 10;
export const CATALOG_MEDIA_BINDING_PREPARATION_DUE_LIMIT = 20;

export interface CatalogMediaBindingPreparationIdentity {
  readonly catalogSnapshotId: string;
  readonly courseId: string;
  readonly publicationHistoryId: string;
}

export interface CatalogMediaBindingPreparationDiscoveryCursor {
  readonly publicationHistoryId: string;
  readonly publishedAt: string;
}

export interface CatalogMediaBindingPreparationDiscoveryHint
  extends CatalogMediaBindingPreparationIdentity, CatalogMediaBindingPreparationDiscoveryCursor {}

export interface CatalogMediaBindingPreparationDiscoveryPage {
  readonly hints: readonly CatalogMediaBindingPreparationDiscoveryHint[];
  /** Advances through inspected history while leaving unoffered candidates for the next page. */
  readonly next: Nullable<CatalogMediaBindingPreparationDiscoveryCursor>;
}

/** Bounds one process-local pass while each page still reads freshly committed rows. */
export interface CatalogMediaBindingPreparationPass<Cursor> {
  readonly through: Cursor;
  after: Nullable<Cursor>;
}

export type CatalogMediaBindingPreparationDueState =
  'PENDING' | 'RETRY_NOT_READY' | 'RETRY_UNAVAILABLE';
export type CatalogMediaBindingPreparationFailureOutcome =
  'NOT_READY' | 'UNAVAILABLE' | 'INTEGRITY_UNAVAILABLE';
export type CatalogMediaBindingPreparationState =
  CatalogMediaBindingPreparationDueState | 'INTEGRITY_UNAVAILABLE' | 'COMPLETE';
export type CatalogMediaBindingPreparationOutcome =
  CatalogMediaBindingPreparationFailureOutcome | 'COMPLETE';

/** Keeps all six PostgreSQL fractional-second digits in the volatile sweep key. */
export interface CatalogMediaBindingPreparationCursor {
  readonly catalogSnapshotId: string;
  readonly dueAt: string;
}

export interface CatalogMediaBindingPreparationHint
  extends CatalogMediaBindingPreparationIdentity, CatalogMediaBindingPreparationCursor {
  readonly state: CatalogMediaBindingPreparationDueState;
  readonly attempts: number;
}

export interface CatalogMediaBindingPreparationFailure {
  readonly observed: CatalogMediaBindingPreparationHint;
  readonly outcome: CatalogMediaBindingPreparationFailureOutcome;
}

export type CatalogMediaBindingPreparationAttempt =
  | { readonly kind: 'COMPLETE' | 'SKIPPED' }
  | ({ readonly kind: 'FAILED' } & CatalogMediaBindingPreparationFailure);

export interface CatalogMediaBindingPreparationMember extends CatalogMediaBindingMember {
  readonly mediaSourceKind: Nullable<MediaContentKind>;
}

export interface CatalogMediaBindingPreparationExistingSeal {
  readonly seal: CatalogMediaBindingSealRow;
  readonly bindings: readonly InsertCatalogMediaBindingRow[];
}

export interface CatalogMediaBindingPreparationLockedContext {
  readonly context: CatalogMediaBindingSealContext;
  readonly members: readonly CatalogMediaBindingPreparationMember[];
  readonly existing: Nullable<CatalogMediaBindingPreparationExistingSeal>;
}

export interface CatalogMediaBindingPreparationFingerprint {
  readonly abiVersion: typeof CATALOG_MEDIA_BINDING_PREPARATION_ABI;
  readonly factsDigest: string;
  readonly membershipCount: number;
  readonly bindingCount: number;
  readonly absenceCount: number;
}

export interface CatalogMediaBindingPreparationCanonicalFacts extends CatalogMediaBindingPreparationFingerprint {
  readonly frame: Buffer;
}

export interface CatalogMediaBindingPreparationCompletion {
  readonly observed: CatalogMediaBindingPreparationHint;
  readonly fingerprint: CatalogMediaBindingPreparationFingerprint;
}
