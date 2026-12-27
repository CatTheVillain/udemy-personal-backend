import type { Nullable } from '#shared/types/absence.types';
import type { MediaContentKind } from '../../../media/application/contracts/media-source.contracts';

/** Identifies the exact published revision selected by the caller. */
export interface SealCatalogSnapshotForAcquisitionInput {
  readonly catalogSnapshotId: string;
}

export interface CatalogMediaBindingKey extends SealCatalogSnapshotForAcquisitionInput {
  readonly stableLessonId: string;
}

/** A supplied version is an equality guard. Omission allows any stored version. */
export interface ResolveCatalogMediaBindingInput extends CatalogMediaBindingKey {
  readonly expectedLessonContentVersion?: number;
}

export interface CatalogMediaBindingFound {
  readonly kind: 'FOUND';
  readonly contentRef: string;
  readonly lessonContentVersion: number;
  readonly contentKind: MediaContentKind;
}

export type CatalogMediaBindingReadResult =
  CatalogMediaBindingFound | { readonly kind: 'ABSENT' } | { readonly kind: 'VERSION_MISMATCH' };

/** Server-derived key for the sealed immutable binding used by protected serving. */
export interface ResolveCatalogAttestedMediaBindingInput {
  readonly authorizedContentRevisionId: string;
  readonly stableLessonId: string;
}

/** Private serving projection derived from the sealed Catalog rows. */
export interface CatalogAttestedMediaBindingFound {
  readonly kind: 'FOUND';
  readonly courseId: string;
  readonly authorizedContentRevisionId: string;
  readonly stableLessonId: string;
  readonly contentProvenanceId: string;
  readonly contentRef: string;
  readonly contentKind: MediaContentKind;
  readonly lessonContentVersion: number;
}

export type CatalogAttestedMediaBindingReadResult =
  | CatalogAttestedMediaBindingFound
  | { readonly kind: 'ABSENT' }
  | { readonly kind: 'NOT_READY' }
  | { readonly kind: 'UNAVAILABLE' };

export interface CatalogMediaBindingSealRow extends SealCatalogSnapshotForAcquisitionInput {
  readonly membershipCount: number;
  readonly bindingCount: number;
  readonly absenceCount: number;
}

export interface SealCatalogMediaBindingResult extends CatalogMediaBindingSealRow {
  readonly kind: 'SEALED';
}

export type CatalogMediaBindingRollbackAttempt =
  | {
      readonly kind: 'NOT_READY';
      readonly code: 'MEDIA_CONTENT_NOT_READY';
      readonly catalogSnapshotId: string;
    }
  | { readonly kind: 'UNAVAILABLE'; readonly code: 'MEDIA_BRIDGE_UNAVAILABLE' };

export type CatalogMediaBindingCaptureAttempt =
  | SealCatalogMediaBindingResult
  | { readonly kind: 'ALREADY_SEALED'; readonly catalogSnapshotId: string }
  | CatalogMediaBindingRollbackAttempt;

export interface CatalogMediaBindingMember {
  readonly stableLessonId: string;
  readonly contentProvenanceId: Nullable<string>;
}

export interface CatalogMediaBindingSealContext extends SealCatalogSnapshotForAcquisitionInput {
  readonly courseId: string;
  readonly members: readonly CatalogMediaBindingMember[];
}

export interface CatalogMediaBindingLockResult {
  readonly context: CatalogMediaBindingSealContext;
  readonly isSealed: boolean;
}

export interface InsertCatalogMediaBindingRow extends CatalogMediaBindingKey {
  readonly contentProvenanceId: string;
  readonly contentRef: string;
  readonly lessonContentVersion: number;
  readonly contentKind: MediaContentKind;
}

export interface CatalogMediaBindingAbsentFact {
  readonly stableLessonId: string;
  readonly reason: 'NULL_OR_ABSENT_PROVENANCE';
}

export interface CatalogMediaBindingSealFacts {
  readonly readyBindings: readonly InsertCatalogMediaBindingRow[];
  readonly absences: readonly CatalogMediaBindingAbsentFact[];
}

export type CatalogMediaBindingObservationSet =
  | { readonly kind: 'NOT_READY' }
  | { readonly kind: 'COMPLETE'; readonly facts: CatalogMediaBindingSealFacts };

export interface SealCatalogMediaBindingInput extends CatalogMediaBindingSealFacts {
  readonly context: CatalogMediaBindingSealContext;
}

type CatalogMediaBindingPreconditionCode =
  | 'SNAPSHOT_NOT_FOUND'
  | 'REVISION_NOT_ACCEPTED'
  | 'PUBLICATION_PROVENANCE_MISSING'
  | 'OBSERVATION_SET_INVALID';

export class CatalogMediaBindingPreconditionError extends Error {
  public constructor(public readonly code: CatalogMediaBindingPreconditionCode) {
    super(code);
  }
}

type CatalogMediaBindingInvariantCode =
  | 'COURSE_MISMATCH'
  | 'PUBLICATION_HISTORY_MISMATCH'
  | 'DUPLICATE_OR_CONFLICTING_BINDING'
  | 'SEALED_ROW_CORRUPT'
  | 'TYPE_MISMATCH';

export class CatalogMediaBindingInvariantError extends Error {
  public constructor(public readonly code: CatalogMediaBindingInvariantCode) {
    super(code);
  }
}

type CatalogMediaBindingUnavailableCode = 'REPOSITORY_FAILURE' | 'LOCK_FAILURE' | 'MAPPER_FAILURE';

export class CatalogMediaBindingUnavailableError extends Error {
  public constructor(public readonly code: CatalogMediaBindingUnavailableCode) {
    super(code);
  }
}
