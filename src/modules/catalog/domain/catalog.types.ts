import type { Nullable, Optional } from '#shared/types/absence.types';

/** Publicly classified revision kinds. `PENDING_LATER` is persistence-only. */
export type CatalogRevisionKind = 'INITIAL' | 'MINOR' | 'ADDITIVE' | 'SUBSTANTIAL';
export type CatalogRevisionPersistenceKind = CatalogRevisionKind | 'PENDING_LATER';
export type CatalogRevisionLifecycle =
  'DRAFT' | 'SUBMITTED' | 'ACCEPTED' | 'RETURNED' | 'SUPERSEDED';
export type CatalogReviewDecision = 'ACCEPT' | 'RETURN';
export type CatalogReviewClassification = 'MINOR' | 'ADDITIVE' | 'SUBSTANTIAL';
export type CatalogListingState = 'LISTED' | 'UNLISTED';
export type CatalogListingReason = 'NONE' | 'OUTDATED';
export type CatalogRestrictionScope = 'NONE' | 'WHOLE_COURSE' | 'AFFECTED_LESSONS';
export type CatalogRestrictionReason = 'NONE' | 'SIGNIFICANT_ERROR' | 'DANGEROUS_OR_RIGHTS';
export type CatalogVisibilityAction =
  | 'UNLIST'
  | 'RELIST'
  | 'RESTRICT_WHOLE_COURSE'
  | 'RESTRICT_AFFECTED_LESSONS'
  | 'RESTORE_RESTRICTION';

export interface PublicVisibility {
  readonly courseId: string;
  readonly courseVersion: number;
  readonly listingState: CatalogListingState;
  readonly restrictionScope: CatalogRestrictionScope;
  readonly action: CatalogVisibilityAction;
}

export interface CatalogAuthoredLesson {
  readonly title: string;
  readonly order: number;
  readonly contentProvenanceId: Nullable<string>;
}

/** Stable identity is supplied only for an existing lesson in a later snapshot. */
export interface CatalogLaterAuthoredLesson extends CatalogAuthoredLesson {
  readonly stableLessonId: Optional<string>;
}

export interface CatalogAuthoredSnapshot {
  readonly title: string;
  readonly description: Nullable<string>;
  readonly priceAmount: number;
  readonly priceCurrency: string;
  readonly lessons: readonly CatalogAuthoredLesson[];
}

export interface CatalogLaterAuthoredSnapshot extends Omit<CatalogAuthoredSnapshot, 'lessons'> {
  readonly lessons: readonly CatalogLaterAuthoredLesson[];
}

export interface AuthorCourse {
  readonly courseId: string;
  readonly ownerId: string;
  readonly currentInitialCandidateId: Nullable<string>;
  readonly currentPublishedRevisionId: Nullable<string>;
  readonly courseVersion: number;
  readonly updatedAt: Date;
}

export interface RevisionLifecycle {
  readonly courseId: string;
  readonly revisionId: string;
  readonly lifecycle: CatalogRevisionLifecycle;
  readonly courseVersion: number;
  readonly submittedAt: Nullable<Date>;
  readonly reviewedAt: Nullable<Date>;
  readonly resolvedClassification: Nullable<CatalogReviewClassification>;
}

export interface CoursePublication {
  readonly courseId: string;
  readonly publishedRevisionId: string;
  readonly courseVersion: number;
  readonly publishedAt: Date;
}

export interface RollbackPublication extends CoursePublication {}
