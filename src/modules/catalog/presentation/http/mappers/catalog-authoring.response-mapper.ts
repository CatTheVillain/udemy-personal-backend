import { AuthorCourse } from '../../../domain/catalog.types';
import { AuthorCourseDto } from '../dto/catalog-authoring.response.dto';

export class CatalogAuthoringResponseMapper {
  public static toDto(course: AuthorCourse): AuthorCourseDto {
    return new AuthorCourseDto(
      course.courseId,
      course.ownerId,
      course.currentInitialCandidateId,
      course.currentPublishedRevisionId,
      course.courseVersion,
      course.updatedAt.toISOString(),
    );
  }
}
