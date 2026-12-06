import { EntityManager } from 'typeorm';

import { CatalogLearningRestrictionFact } from '../../../application/contracts/catalog-learning-snapshot.contracts';
import { CatalogListingState } from '../../../domain/catalog.types';
import { CourseEntity } from '../entities/course.entity';
import { CoursePublicVisibilityStateEntity } from '../entities/course-public-visibility-state.entity';
import { readTrustedVisibilityEvidence } from './catalog-public-visibility-provenance';
import { TypeOrmCatalogCourseRepository } from './typeorm-catalog-course.repository';
import type { Nullable } from '#shared/types/absence.types';

export interface CatalogLearningVisibilityContext {
  readonly course: CourseEntity;
  readonly restriction: Nullable<CatalogLearningRestrictionFact>;
  readonly listingState: Nullable<CatalogListingState>;
}

export class CatalogLearningVisibilityReader {
  private readonly courses: TypeOrmCatalogCourseRepository;

  public constructor(private readonly entityManager: EntityManager) {
    this.courses = new TypeOrmCatalogCourseRepository(entityManager);
  }

  public async resolve(courseId: string): Promise<Nullable<CatalogLearningVisibilityContext>> {
    const course = await this.courses.lockById(courseId);
    if (course === null) return null;
    const state = await this.entityManager
      .getRepository(CoursePublicVisibilityStateEntity)
      .findOne({ where: { courseId: course.id }, lock: { mode: 'pessimistic_write' } });
    if (state === null || state.courseVersion !== course.courseVersion)
      return { course, restriction: null, listingState: null };
    const evidence = await readTrustedVisibilityEvidence(this.entityManager, course, state, true);
    if (evidence === null) return { course, restriction: null, listingState: null };
    if (state.restrictionScope === 'NONE' || state.restrictionScope === 'WHOLE_COURSE')
      return evidence.affectedLessons.length === 0
        ? {
            course,
            restriction: { scope: state.restrictionScope, affectedStableLessonIds: [] },
            listingState: state.listingState,
          }
        : { course, restriction: null, listingState: null };
    if (
      state.restrictionScope !== 'AFFECTED_LESSONS' ||
      state.currentEventId === null ||
      evidence.affectedLessons.length === 0
    )
      return { course, restriction: null, listingState: null };
    return {
      course,
      restriction: {
        scope: state.restrictionScope,
        affectedStableLessonIds: evidence.affectedLessons.map((item) => item.stableLessonId),
      },
      listingState: state.listingState,
    };
  }
}
