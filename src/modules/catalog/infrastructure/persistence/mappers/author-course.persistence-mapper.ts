import { AuthorCourse } from '../../../domain/catalog.types';
import { CourseEntity } from '../entities/course.entity';

export class AuthorCoursePersistenceMapper {
  public static toDomain(entity: CourseEntity): AuthorCourse {
    return {
      courseId: entity.id,
      ownerId: entity.ownerId,
      currentInitialCandidateId: entity.currentInitialCandidateId,
      currentPublishedRevisionId: entity.currentPublishedRevisionId,
      courseVersion: entity.courseVersion,
      updatedAt: entity.updatedAt,
    };
  }
}
