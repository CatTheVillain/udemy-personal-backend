import type {
  CatalogRevisionLifecycle,
  CatalogRevisionPersistenceKind,
} from '../../../domain/catalog.types';
import type { Nullable } from '#shared/types/absence.types';

export type CatalogLearningProjection = 'FULL' | 'LIST';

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
