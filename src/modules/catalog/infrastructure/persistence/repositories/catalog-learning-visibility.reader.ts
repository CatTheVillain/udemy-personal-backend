import { EntityManager } from 'typeorm';

import { CatalogLearningRestrictionFact } from '../../../application/contracts/catalog-learning-snapshot.contracts';
import { CourseEntity } from '../entities/course.entity';
import { CoursePublicVisibilityStateEntity } from '../entities/course-public-visibility-state.entity';
import { readTrustedVisibilityEvidence } from './catalog-public-visibility-provenance';
import { Nullable } from '#shared/types/absence.types';

export interface CatalogLearningVisibilityContext {
  readonly course: CourseEntity;
  readonly restriction: Nullable<CatalogLearningRestrictionFact>;
}

export class CatalogLearningVisibilityReader {
  public constructor(private readonly entityManager: EntityManager) {}

  public async resolve(courseId: string): Promise<Nullable<CatalogLearningVisibilityContext>> {
    const runner = this.entityManager.queryRunner;
    if (runner === undefined || runner.isReleased || !runner.isTransactionActive)
      throw new Error('Catalog Learning lookup requires an active transaction manager.');
    const course = await this.entityManager
      .getRepository(CourseEntity)
      .findOne({ where: { id: courseId }, lock: { mode: 'pessimistic_write' } });
    if (course === null) return null;
    const state = await this.entityManager
      .getRepository(CoursePublicVisibilityStateEntity)
      .findOne({ where: { courseId: course.id }, lock: { mode: 'pessimistic_write' } });
    if (state === null || state.courseVersion !== course.courseVersion)
      return { course, restriction: null };
    const evidence = await readTrustedVisibilityEvidence(this.entityManager, course, state, true);
    if (evidence === null) return { course, restriction: null };
    if (state.restrictionScope === 'NONE' || state.restrictionScope === 'WHOLE_COURSE')
      return evidence.affectedLessons.length === 0
        ? { course, restriction: { scope: state.restrictionScope, affectedStableLessonIds: [] } }
        : { course, restriction: null };
    if (state.restrictionScope !== 'AFFECTED_LESSONS' || state.currentEventId === null)
      return { course, restriction: null };
    return evidence.affectedLessons.length === 0
      ? { course, restriction: null }
      : {
          course,
          restriction: {
            scope: state.restrictionScope,
            affectedStableLessonIds: evidence.affectedLessons.map((item) => item.stableLessonId),
          },
        };
  }
}
