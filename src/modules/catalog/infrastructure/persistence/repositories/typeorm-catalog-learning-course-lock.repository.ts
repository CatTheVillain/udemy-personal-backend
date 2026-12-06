import { EntityManager } from 'typeorm';

import {
  CatalogLearningCourseLockInput,
  CatalogLearningCourseLockUnavailableError,
  CatalogLearningCourseMissingError,
  CatalogLearningCourseLockResult,
} from '../../../application/contracts/catalog-learning-course-lock.contracts';
import { CatalogLearningCourseLockPort } from '../../../application/interfaces/catalog-learning-course-lock.port';
import { CatalogLearningCourseLockMapper } from '../mappers/catalog-learning-course-lock.mapper';
import { TypeOrmCatalogCourseRepository } from './typeorm-catalog-course.repository';
import { isUuid } from '#shared/validation/uuid.validation';

/** Learning-facing adapter for the caller-owned canonical Course row lock. */
export class TypeOrmCatalogLearningCourseLockRepository implements CatalogLearningCourseLockPort {
  private readonly courses: TypeOrmCatalogCourseRepository;

  public constructor(entityManager: EntityManager) {
    this.courses = new TypeOrmCatalogCourseRepository(entityManager);
  }

  public async lock(
    input: CatalogLearningCourseLockInput,
  ): Promise<CatalogLearningCourseLockResult> {
    try {
      if (!isUuid(input.courseId))
        throw new Error('Catalog Learning Course lock input is invalid.');
      const course = await this.courses.lockById(input.courseId);
      if (course === null) throw new CatalogLearningCourseMissingError(input.courseId);
      return CatalogLearningCourseLockMapper.toContract(course);
    } catch (error: unknown) {
      if (error instanceof CatalogLearningCourseMissingError) throw error;
      throw new CatalogLearningCourseLockUnavailableError();
    }
  }
}
