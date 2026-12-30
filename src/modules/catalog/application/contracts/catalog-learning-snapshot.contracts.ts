import { CatalogRestrictionScope, CatalogRevisionKind } from '../../domain/catalog.types';
import { Nullable } from '#shared/types/absence.types';

export interface CatalogLearningAcquiredRevisionKey {
  readonly courseId: string;
  readonly acquiredCourseRevisionId: string;
}

export interface ResolveCatalogLearningSnapshotInput extends CatalogLearningAcquiredRevisionKey {
  readonly actorId: string;
}

export interface CatalogLearningLessonDescriptor {
  readonly stableLessonId: string;
  readonly title: string;
  readonly order: number;
}

export interface CatalogLearningRestrictionFact {
  readonly scope: CatalogRestrictionScope;
  readonly affectedStableLessonIds: readonly string[];
}

export interface CatalogLearningSnapshot {
  readonly courseId: string;
  readonly acquiredCourseRevisionId: string;
  readonly courseOwnerId: string;
  readonly currentPublishedRevisionId: Nullable<string>;
  readonly authorizedContentRevisionId: string;
  readonly authorizedContentKind: CatalogRevisionKind;
  readonly restriction: CatalogLearningRestrictionFact;
  readonly lessons: readonly CatalogLearningLessonDescriptor[];
}
