import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

import {
  ApiResponse,
  PaginatedApiResponse,
  PaginationLinks,
  PaginationMeta,
} from '#shared/http/api-response';
import type { Nullable } from '#shared/types/absence.types';
import type { MyLearningAccessState } from '../../../domain/learning.types';
import type { EnrollmentOrganizationState } from '../../../domain/learning.types';
import type { SanitizedMarkdown } from '../../../../media/domain/media-markdown';

export class MyLearningItemResponseDto {
  @ApiProperty({ format: 'uuid' }) declare public readonly enrollmentTarget: string;
  @ApiProperty({ format: 'uuid' }) declare public readonly courseId: string;
  @ApiProperty({ format: 'uuid' }) declare public readonly acquiredCourseRevisionId: string;
  @ApiProperty({ format: 'uuid' }) declare public readonly authorizedContentRevisionId: string;
  @ApiProperty({ enum: ['AVAILABLE', 'RESTRICTED', 'REVOKED'] })
  declare public readonly accessState: MyLearningAccessState;
  @ApiProperty({ type: String, nullable: true })
  declare public readonly restrictionNotice: Nullable<string>;
  @ApiProperty({ format: 'date-time' }) declare public readonly updatedAt: string;
  @ApiPropertyOptional({ enum: ['ACTIVE', 'ARCHIVED'] })
  declare public readonly organizationState?: EnrollmentOrganizationState;
  @ApiPropertyOptional({ type: String, format: 'date-time', nullable: true })
  declare public readonly archivedAt?: Nullable<string>;
  @ApiPropertyOptional({ pattern: '^(?:0|[1-9][0-9]{0,18})$' })
  declare public readonly organizationVersion?: string;
}

export class EnrollmentOrganizationDataDto {
  @ApiProperty({ format: 'uuid' }) declare public readonly enrollmentTarget: string;
  @ApiProperty({ enum: ['ACTIVE', 'ARCHIVED'] })
  declare public readonly organizationState: EnrollmentOrganizationState;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  declare public readonly archivedAt: Nullable<string>;
  @ApiProperty({ pattern: '^(?:0|[1-9][0-9]{0,18})$' })
  declare public readonly organizationVersion: string;
}

export class EnrollmentOrganizationResponseDto extends ApiResponse<EnrollmentOrganizationDataDto> {
  @ApiProperty({ type: () => EnrollmentOrganizationDataDto })
  declare public readonly data: EnrollmentOrganizationDataDto;
}

export class MyLearningPaginationMetaDto extends PaginationMeta {
  @ApiProperty({ type: 'integer', minimum: 1 }) declare public readonly currentPage: number;
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 50 })
  declare public readonly itemsPerPage: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) declare public readonly totalItems: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) declare public readonly totalPages: number;
}

export class MyLearningPaginationLinksDto extends PaginationLinks {
  @ApiProperty() declare public readonly current: string;
  @ApiProperty() declare public readonly first: string;
  @ApiProperty() declare public readonly last: string;
  @ApiPropertyOptional() declare public readonly previous?: string;
  @ApiPropertyOptional() declare public readonly next?: string;
}

export class MyLearningResponseDto extends PaginatedApiResponse<MyLearningItemResponseDto> {
  @ApiProperty({ type: () => MyLearningItemResponseDto, isArray: true })
  declare public readonly data: MyLearningItemResponseDto[];
  @ApiProperty({ type: () => MyLearningPaginationMetaDto })
  declare public readonly meta: MyLearningPaginationMetaDto;
  @ApiProperty({ type: () => MyLearningPaginationLinksDto })
  declare public readonly links: MyLearningPaginationLinksDto;
}

export class LearningCurriculumLessonResponseDto {
  @ApiProperty({ format: 'uuid' }) declare public readonly stableLessonId: string;
  @ApiProperty() declare public readonly title: string;
  @ApiProperty({ type: 'integer', minimum: 0 }) declare public readonly position: number;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  declare public readonly completedAt: Nullable<string>;
}

export class LearningCurriculumDataDto {
  @ApiProperty({ format: 'uuid' }) declare public readonly enrollmentTarget: string;
  @ApiProperty({ format: 'uuid' }) declare public readonly courseId: string;
  @ApiProperty({ format: 'uuid' }) declare public readonly acquiredCourseRevisionId: string;
  @ApiProperty({ format: 'uuid' }) declare public readonly authorizedContentRevisionId: string;
  @ApiProperty({ type: () => LearningCurriculumLessonResponseDto, isArray: true })
  declare public readonly lessons: LearningCurriculumLessonResponseDto[];
}

export class LearningCurriculumResponseDto extends ApiResponse<LearningCurriculumDataDto> {
  @ApiProperty({ type: () => LearningCurriculumDataDto })
  declare public readonly data: LearningCurriculumDataDto;
}

export class LessonProgressDataDto {
  @ApiProperty({ format: 'uuid' }) declare public readonly enrollmentTarget: string;
  @ApiProperty({ format: 'uuid' }) declare public readonly stableLessonId: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  declare public readonly completedAt: Nullable<string>;
}

export class LessonProgressResponseDto extends ApiResponse<LessonProgressDataDto> {
  @ApiProperty({ type: () => LessonProgressDataDto })
  declare public readonly data: LessonProgressDataDto;
}

export class ProtectedLessonTextDataDto {
  @ApiProperty({ enum: ['TEXT'] }) declare public readonly contentKind: 'TEXT';
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description: 'The canonical sanitized Markdown document AST for the exact admitted revision.',
  })
  declare public readonly document: SanitizedMarkdown;
}

export class ProtectedLessonTextResponseDto extends ApiResponse<ProtectedLessonTextDataDto> {
  @ApiProperty({ type: () => ProtectedLessonTextDataDto })
  declare public readonly data: ProtectedLessonTextDataDto;
}
