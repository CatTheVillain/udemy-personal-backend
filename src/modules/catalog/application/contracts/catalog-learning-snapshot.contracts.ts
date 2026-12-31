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

export interface CatalogLearningSnapshotBinding extends CatalogLearningAcquiredRevisionKey {
  readonly authorizedContentRevisionId: string;
  readonly restriction: CatalogLearningRestrictionFact;
}

export interface CatalogLearningSnapshot extends CatalogLearningSnapshotBinding {
  readonly courseOwnerId: string;
  readonly currentPublishedRevisionId: Nullable<string>;
  readonly authorizedContentKind: CatalogRevisionKind;
  readonly lessons: readonly CatalogLearningLessonDescriptor[];
}

export interface CatalogLearningListSnapshot extends CatalogLearningSnapshotBinding {
  readonly stableLessonIds: readonly string[];
}
