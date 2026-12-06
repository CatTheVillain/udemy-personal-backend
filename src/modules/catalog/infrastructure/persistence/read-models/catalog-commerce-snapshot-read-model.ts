import type { Nullable } from '#shared/types/absence.types';

export interface CatalogCommerceSnapshotReadModelRequest {
  readonly requestedCourseId: string;
}

export interface CatalogCommerceCourseRawFact {
  readonly courseId: unknown;
  readonly version: unknown;
}

export interface CatalogCommerceCurrentPointerRawFact {
  readonly selectedRevisionId: unknown;
}

export interface CatalogCommerceRevisionRawFact {
  readonly revisionId: unknown;
  readonly courseId: unknown;
  readonly kind: unknown;
  readonly lifecycleState: unknown;
}

export interface CatalogCommerceRevisionSealRawFact {
  readonly courseRevisionId: unknown;
}

export interface CatalogCommercePublicationHistoryRawFact {
  readonly historyId: unknown;
  readonly courseId: unknown;
  readonly publishedRevisionId: unknown;
  readonly previousPublishedRevisionId: unknown;
  readonly courseVersion: unknown;
  readonly transitionKind: unknown;
}

export interface CatalogCommercePriceRawFact {
  readonly amount: unknown;
  readonly currency: unknown;
}

export interface CatalogCommercePublicListingRawFact {
  readonly courseId: unknown;
  readonly publicationHistoryId: unknown;
}

export interface CatalogCommerceVisibilityStateRawFact {
  readonly courseId: unknown;
  readonly listingState: unknown;
  readonly listingReason: unknown;
  readonly restrictionScope: unknown;
  readonly restrictionReason: unknown;
  readonly courseVersion: unknown;
  readonly currentEventId: unknown;
  readonly markerHistoryId: unknown;
  readonly sourceKind: unknown;
}

export interface CatalogCommerceVisibilityEventRawFact {
  readonly eventId: unknown;
  readonly courseId: unknown;
  readonly expectedCourseVersion: unknown;
  readonly resultingCourseVersion: unknown;
  readonly afterListingState: unknown;
  readonly afterListingReason: unknown;
  readonly afterRestrictionScope: unknown;
  readonly afterRestrictionReason: unknown;
  readonly affectedLessonCount: unknown;
}

export interface CatalogCommerceAffectedLessonRawFact {
  readonly eventId: unknown;
  readonly stableLessonId: unknown;
}

export interface CatalogCommerceKnownStableLessonIdsRawFact {
  readonly courseId: unknown;
  readonly stableLessonIds: unknown;
}

export interface CatalogCommerceCourseAbsentReadModel {
  readonly kind: 'COURSE_ABSENT';
  readonly requestedCourseId: string;
}

export interface CatalogCommerceCoursePresentReadModel {
  readonly kind: 'COURSE_PRESENT';
  readonly requestedCourseId: string;
  readonly rawCourse: CatalogCommerceCourseRawFact;
  readonly rawCurrentPointer: CatalogCommerceCurrentPointerRawFact;
  readonly rawSelectedRevision: Nullable<CatalogCommerceRevisionRawFact>;
  readonly rawSelectedRevisionSeal: Nullable<CatalogCommerceRevisionSealRawFact>;
  readonly rawLatestPublicationHistory: Nullable<CatalogCommercePublicationHistoryRawFact>;
  readonly rawSelectedPrice: Nullable<CatalogCommercePriceRawFact>;
  readonly rawPublicListing: Nullable<CatalogCommercePublicListingRawFact>;
  readonly rawVisibilityState: Nullable<CatalogCommerceVisibilityStateRawFact>;
  readonly rawVisibilityMarkerHistory: Nullable<CatalogCommercePublicationHistoryRawFact>;
  readonly rawVisibilityCurrentEvent: Nullable<CatalogCommerceVisibilityEventRawFact>;
  readonly rawVisibilityLatestEvent: Nullable<CatalogCommerceVisibilityEventRawFact>;
  readonly rawVisibilityAffectedLessons: readonly CatalogCommerceAffectedLessonRawFact[];
  readonly rawKnownStableLessonIds: CatalogCommerceKnownStableLessonIdsRawFact;
}

export type CatalogCommerceSnapshotReadModel =
  CatalogCommerceCourseAbsentReadModel | CatalogCommerceCoursePresentReadModel;
