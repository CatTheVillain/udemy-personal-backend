import type { LearningCurriculum } from '../../../application/contracts/learning-access.contracts';
import type { LearningLessonProgress } from '../../../application/contracts/lesson-progress.contracts';
import type {
  MyLearningPage,
  MyLearningPageQuery,
} from '../../../application/contracts/my-learning.contracts';
import type { EnrollmentOrganizationState } from '../../../domain/learning.types';
import type { EnrollmentOrganization } from '../../../application/contracts/learning-organization.contracts';
import {
  LearningCurriculumResponseDto,
  EnrollmentOrganizationResponseDto,
  LessonProgressResponseDto,
  MyLearningPaginationLinksDto,
  MyLearningPaginationMetaDto,
  MyLearningResponseDto,
} from '../dto/learning.response.dto';

export class LearningResponseMapper {
  public static toList(result: MyLearningPage, query: MyLearningPageQuery): MyLearningResponseDto {
    const totalPages = Math.ceil(result.totalItems / query.limit);
    const lastPage = Math.max(1, totalPages);
    const links = new MyLearningPaginationLinksDto(
      pageLink(query.page, query.limit, query.organizationState),
      pageLink(1, query.limit, query.organizationState),
      pageLink(lastPage, query.limit, query.organizationState),
      query.page > 1
        ? pageLink(Math.min(query.page - 1, lastPage), query.limit, query.organizationState)
        : undefined,
      query.page < lastPage
        ? pageLink(query.page + 1, query.limit, query.organizationState)
        : undefined,
    );
    return new MyLearningResponseDto(
      result.items.map((row) => ({
        enrollmentTarget: row.enrollmentTarget,
        courseId: row.courseId,
        acquiredCourseRevisionId: row.acquiredCourseRevisionId,
        authorizedContentRevisionId: row.authorizedContentRevisionId,
        accessState: row.accessState,
        restrictionNotice: row.restrictionNotice,
        updatedAt: row.updatedAt,
        ...(query.organizationState === undefined
          ? {}
          : {
              organizationState: row.organizationState,
              archivedAt: row.archivedAt,
              organizationVersion: row.organizationVersion,
            }),
      })),
      new MyLearningPaginationMetaDto(query.page, query.limit, result.totalItems, totalPages),
      links,
    );
  }

  public static toOrganization(
    organization: EnrollmentOrganization,
  ): EnrollmentOrganizationResponseDto {
    return new EnrollmentOrganizationResponseDto(organization);
  }

  public static toCurriculum(curriculum: LearningCurriculum): LearningCurriculumResponseDto {
    return new LearningCurriculumResponseDto({
      enrollmentTarget: curriculum.enrollmentTarget,
      courseId: curriculum.courseId,
      acquiredCourseRevisionId: curriculum.acquiredCourseRevisionId,
      authorizedContentRevisionId: curriculum.authorizedContentRevisionId,
      lessons: curriculum.lessons.map((lesson) => ({
        stableLessonId: lesson.stableLessonId,
        title: lesson.title,
        position: lesson.order,
        completedAt: lesson.completedAt,
      })),
    });
  }

  public static toProgress(progress: LearningLessonProgress): LessonProgressResponseDto {
    return new LessonProgressResponseDto({
      enrollmentTarget: progress.enrollmentTarget,
      stableLessonId: progress.stableLessonId,
      completedAt: progress.completedAt,
    });
  }
}

function pageLink(
  page: number,
  limit: number,
  organizationState?: EnrollmentOrganizationState,
): string {
  const selector = organizationState === undefined ? '' : `&organizationState=${organizationState}`;
  return `/api/v1/learning?page=${page}&limit=${limit}${selector}`;
}
