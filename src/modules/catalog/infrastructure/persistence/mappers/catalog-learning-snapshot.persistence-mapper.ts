import {
  CatalogLearningListSnapshot,
  CatalogLearningRestrictionFact,
  CatalogLearningSnapshot,
} from '../../../application/contracts/catalog-learning-snapshot.contracts';
import { CatalogRevisionKind, CatalogRevisionPersistenceKind } from '../../../domain/catalog.types';
import type { CourseEntity } from '../entities/course.entity';
import { CourseRevisionLessonEntity } from '../entities/course-revision-lesson.entity';
import type { Nullable } from '#shared/types/absence.types';
import type {
  CatalogLearningCourse,
  CatalogLearningLessonMembership,
  CatalogLearningSelectedRevision,
} from '../read-models/catalog-learning-projection.read-model';

export interface CatalogLearningSnapshotAuthority<TCourse extends CatalogLearningCourse> {
  readonly acquiredRevisionId: string;
  readonly authorizedRevision: CatalogLearningSelectedRevision;
  readonly course: TCourse;
  readonly restriction: CatalogLearningRestrictionFact;
}

/** Maps locked persistence rows to the narrow Catalog-to-Learning read contract. */
export class CatalogLearningSnapshotPersistenceMapper {
  public static toContract(
    input: CatalogLearningSnapshotAuthority<CourseEntity>,
    lessons: readonly CourseRevisionLessonEntity[],
  ): Nullable<CatalogLearningSnapshot> {
    const authorizedContentKind = toRevisionKind(input.authorizedRevision.kind);
    if (authorizedContentKind === null) return null;
    return {
      courseId: input.course.id,
      acquiredCourseRevisionId: input.acquiredRevisionId,
      courseOwnerId: input.course.ownerId,
      currentPublishedRevisionId: input.course.currentPublishedRevisionId,
      authorizedContentRevisionId: input.authorizedRevision.id,
      authorizedContentKind,
      restriction: input.restriction,
      lessons: lessons.map((lesson) => ({
        stableLessonId: lesson.stableLessonId,
        title: lesson.title,
        order: lesson.order,
      })),
    };
  }

  public static toListContract(
    input: CatalogLearningSnapshotAuthority<CatalogLearningCourse>,
    lessons: readonly CatalogLearningLessonMembership[],
  ): Nullable<CatalogLearningListSnapshot> {
    if (toRevisionKind(input.authorizedRevision.kind) === null) return null;
    return {
      courseId: input.course.id,
      acquiredCourseRevisionId: input.acquiredRevisionId,
      authorizedContentRevisionId: input.authorizedRevision.id,
      restriction: input.restriction,
      stableLessonIds: lessons.map((lesson) => lesson.stableLessonId),
    };
  }
}

function toRevisionKind(kind: CatalogRevisionPersistenceKind): Nullable<CatalogRevisionKind> {
  return kind === 'INITIAL' || kind === 'MINOR' || kind === 'ADDITIVE' || kind === 'SUBSTANTIAL'
    ? kind
    : null;
}
