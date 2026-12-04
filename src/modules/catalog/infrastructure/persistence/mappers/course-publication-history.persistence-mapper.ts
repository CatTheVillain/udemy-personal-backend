import { CoursePublication } from '../../../domain/catalog.types';
import { CoursePublicationHistoryEntity } from '../entities/course-publication-history.entity';

export class CoursePublicationHistoryPersistenceMapper {
  public static toDomain(entity: CoursePublicationHistoryEntity): CoursePublication {
    return {
      courseId: entity.courseId,
      publishedRevisionId: entity.publishedRevisionId,
      courseVersion: entity.courseVersion,
      publishedAt: entity.publishedAt,
    };
  }
}
