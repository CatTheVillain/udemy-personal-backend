import { EntityManager } from 'typeorm';

import { CatalogLearningRestrictionFact } from '../../../application/contracts/catalog-learning-snapshot.contracts';
import { CatalogListingState } from '../../../domain/catalog.types';
import type { CourseEntity } from '../entities/course.entity';
import { CoursePublicVisibilityStateEntity } from '../entities/course-public-visibility-state.entity';
import type {
  CatalogLearningCourse,
  CatalogLearningProjection,
  CatalogLearningVisibilityState,
} from '../read-models/catalog-learning-projection.read-model';
import { readTrustedVisibilityEvidence } from './catalog-public-visibility-provenance';
import { TypeOrmCatalogCourseRepository } from './typeorm-catalog-course.repository';
import type { Nullable } from '#shared/types/absence.types';

export interface CatalogLearningVisibilityContext<TCourse extends CatalogLearningCourse> {
  readonly course: TCourse;
  readonly hasTrustedInitialMarker: boolean;
  readonly restriction: Nullable<CatalogLearningRestrictionFact>;
  readonly listingState: Nullable<CatalogListingState>;
}

export class CatalogLearningVisibilityReader {
  private readonly courses: TypeOrmCatalogCourseRepository;

  public constructor(private readonly entityManager: EntityManager) {
    this.courses = new TypeOrmCatalogCourseRepository(entityManager);
  }

  public async resolve(
    courseId: string,
  ): Promise<Nullable<CatalogLearningVisibilityContext<CourseEntity>>> {
    return this.resolveLockedCourse(await this.courses.lockById(courseId), 'FULL');
  }

  /** Replays the locked visibility evidence for My Learning and its notice reread. */
  public async resolveList(
    courseId: string,
  ): Promise<Nullable<CatalogLearningVisibilityContext<CatalogLearningCourse>>> {
    return this.resolveLockedCourse(await this.courses.lockForLearningList(courseId), 'LIST');
  }

  private async resolveLockedCourse<TCourse extends CatalogLearningCourse>(
    course: Nullable<TCourse>,
    projection: CatalogLearningProjection,
  ): Promise<Nullable<CatalogLearningVisibilityContext<TCourse>>> {
    if (course === null) return null;
    const state = await this.lockVisibilityState(course.id, projection);
    const unavailable: CatalogLearningVisibilityContext<TCourse> = {
      course,
      hasTrustedInitialMarker: false,
      restriction: null,
      listingState: null,
    };
    if (state === null || state.courseVersion !== course.courseVersion) return unavailable;
    const evidence = await readTrustedVisibilityEvidence(
      this.entityManager,
      course,
      state,
      true,
      projection,
    );
    if (evidence === null) return unavailable;
    if (state.restrictionScope === 'NONE' || state.restrictionScope === 'WHOLE_COURSE')
      return evidence.affectedLessons.length === 0
        ? {
            course,
            hasTrustedInitialMarker: state.sourceKind === 'INITIAL_MARKER',
            restriction: { scope: state.restrictionScope, affectedStableLessonIds: [] },
            listingState: state.listingState,
          }
        : unavailable;
    if (
      state.restrictionScope !== 'AFFECTED_LESSONS' ||
      state.currentEventId === null ||
      evidence.affectedLessons.length === 0
    )
      return unavailable;
    return {
      course,
      hasTrustedInitialMarker: false,
      restriction: {
        scope: state.restrictionScope,
        affectedStableLessonIds: evidence.affectedLessons.map((item) => item.stableLessonId),
      },
      listingState: state.listingState,
    };
  }

  private async lockVisibilityState(
    courseId: string,
    projection: CatalogLearningProjection,
  ): Promise<Nullable<CatalogLearningVisibilityState>> {
    const state = this.entityManager
      .getRepository(CoursePublicVisibilityStateEntity)
      .createQueryBuilder('CoursePublicVisibilityStateEntity')
      .setFindOptions({
        where: { courseId },
        lock: { mode: 'pessimistic_write' },
        take: 1,
      });
    if (projection === 'FULL') return state.getOne();
    const row = await state
      .select('CoursePublicVisibilityStateEntity.listingState', 'listingState')
      .addSelect('CoursePublicVisibilityStateEntity.listingReason', 'listingReason')
      .addSelect('CoursePublicVisibilityStateEntity.restrictionScope', 'restrictionScope')
      .addSelect('CoursePublicVisibilityStateEntity.restrictionReason', 'restrictionReason')
      .addSelect('CoursePublicVisibilityStateEntity.courseVersion', 'courseVersion')
      .addSelect('CoursePublicVisibilityStateEntity.currentEventId', 'currentEventId')
      .addSelect('CoursePublicVisibilityStateEntity.markerHistoryId', 'markerHistoryId')
      .addSelect('CoursePublicVisibilityStateEntity.sourceKind', 'sourceKind')
      .getRawOne<CatalogLearningVisibilityState>();
    return row ?? null;
  }
}
