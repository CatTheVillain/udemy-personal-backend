import type {
  CatalogListingReason,
  CatalogListingState,
  CatalogRestrictionReason,
  CatalogRestrictionScope,
  CatalogRevisionLifecycle,
  CatalogRevisionPersistenceKind,
} from '../../../domain/catalog.types';
import type { Nullable } from '#shared/types/absence.types';

export type CatalogLearningProjection = 'FULL' | 'LIST';

export interface CatalogLearningCourse {
  readonly id: string;
  readonly currentPublishedRevisionId: Nullable<string>;
  readonly courseVersion: number;
}

export interface CatalogLearningVisibilityState {
  readonly listingState: CatalogListingState;
  readonly listingReason: CatalogListingReason;
  readonly restrictionScope: CatalogRestrictionScope;
  readonly restrictionReason: CatalogRestrictionReason;
  readonly courseVersion: number;
  readonly currentEventId: Nullable<string>;
  readonly markerHistoryId: Nullable<string>;
  readonly sourceKind: 'INITIAL_MARKER' | 'MODERATION_EVENT';
}

export interface CatalogLearningSelectedRevision {
  readonly id: string;
  readonly kind: CatalogRevisionPersistenceKind;
}

export interface CatalogLearningAcquiredRevision extends CatalogLearningSelectedRevision {
  readonly courseId: string;
  readonly lifecycle: CatalogRevisionLifecycle;
}

export interface CatalogLearningInitialPublicationMarker {
  readonly id: string;
  readonly transitionKind: string;
  readonly previousPublishedRevisionId: Nullable<string>;
  readonly courseVersion: number;
}

export interface CatalogLearningLessonMembership {
  readonly stableLessonId: string;
}
