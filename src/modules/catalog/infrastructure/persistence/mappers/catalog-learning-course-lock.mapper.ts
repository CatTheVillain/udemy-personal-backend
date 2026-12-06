import { CatalogLearningCourseLockResult } from '../../../application/contracts/catalog-learning-course-lock.contracts';
import { CourseEntity } from '../entities/course.entity';
import { isUuid } from '#shared/validation/uuid.validation';

/** Maps an invariant-valid locked Course row to narrow Learning identity facts. */
export class CatalogLearningCourseLockMapper {
  public static toContract(course: CourseEntity): CatalogLearningCourseLockResult {
    if (!isUuid(course.id) || !isUuid(course.ownerId))
      throw new Error('Catalog Learning Course lock identity invariant failed.');
    return {
      courseId: course.id,
      courseOwnerId: course.ownerId,
    };
  }
}
