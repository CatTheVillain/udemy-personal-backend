import {
  CatalogLearningRestrictionFact,
  CatalogLearningSnapshot,
} from '../../../application/contracts/catalog-learning-snapshot.contracts';
import { CatalogRevisionKind, CatalogRevisionPersistenceKind } from '../../../domain/catalog.types';
import { CourseEntity } from '../entities/course.entity';
import { CourseRevisionEntity } from '../entities/course-revision.entity';
import { CourseRevisionLessonEntity } from '../entities/course-revision-lesson.entity';
import type { Nullable } from '#shared/types/absence.types';

export interface CatalogLearningSnapshotPersistenceInput {
  readonly acquiredRevision: CourseRevisionEntity;
  readonly authorizedRevision: CourseRevisionEntity;
  readonly course: CourseEntity;
  readonly lessons: readonly CourseRevisionLessonEntity[];
  readonly restriction: CatalogLearningRestrictionFact;
}

/** Maps locked persistence rows to the narrow Catalog-to-Learning read contract. */
export class CatalogLearningSnapshotPersistenceMapper {
  public static toContract(
    input: CatalogLearningSnapshotPersistenceInput,
  ): Nullable<CatalogLearningSnapshot> {
    const authorizedContentKind = toRevisionKind(input.authorizedRevision.kind);
    if (authorizedContentKind === null) return null;
    return {
      courseId: input.course.id,
      acquiredCourseRevisionId: input.acquiredRevision.id,
      courseOwnerId: input.course.ownerId,
      currentPublishedRevisionId: input.course.currentPublishedRevisionId,
      authorizedContentRevisionId: input.authorizedRevision.id,
      authorizedContentKind,
      restriction: input.restriction,
      lessons: input.lessons.map((lesson) => ({
        stableLessonId: lesson.stableLessonId,
        title: lesson.title,
        order: lesson.order,
      })),
    };
  }
}

function toRevisionKind(kind: CatalogRevisionPersistenceKind): Nullable<CatalogRevisionKind> {
  return kind === 'INITIAL' || kind === 'MINOR' || kind === 'ADDITIVE' || kind === 'SUBSTANTIAL'
    ? kind
    : null;
}
