import type { Nullable } from '#shared/types/absence.types';

export type CatalogRevisionKind = 'INITIAL';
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

export interface CatalogAuthoredSnapshot {
  readonly title: string;
  readonly description: Nullable<string>;
  readonly priceAmount: number;
  readonly priceCurrency: string;
  readonly lessons: readonly CatalogAuthoredLesson[];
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
