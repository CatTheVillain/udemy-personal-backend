import { ApiProperty } from '@nestjs/swagger';
import { Nullable } from '#shared/types/absence.types';

export class AuthorCourseDto {
  @ApiProperty({ format: 'uuid' }) public readonly courseId: string;
  @ApiProperty({ format: 'uuid' }) public readonly ownerId: string;
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  public readonly currentInitialCandidateId: Nullable<string>;
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  public readonly currentPublishedRevisionId: Nullable<string>;
  @ApiProperty({ type: 'integer', minimum: 0 }) public readonly courseVersion: number;
  @ApiProperty({ format: 'date-time' }) public readonly updatedAt: string;

  public constructor(
    courseId: string,
    ownerId: string,
    currentInitialCandidateId: Nullable<string>,
    currentPublishedRevisionId: Nullable<string>,
    courseVersion: number,
    updatedAt: string,
  ) {
    this.courseId = courseId;
    this.ownerId = ownerId;
    this.currentInitialCandidateId = currentInitialCandidateId;
    this.currentPublishedRevisionId = currentPublishedRevisionId;
    this.courseVersion = courseVersion;
    this.updatedAt = updatedAt;
  }
}

export class AuthorCourseApiResponseDto {
  @ApiProperty({ type: () => AuthorCourseDto }) public readonly data: AuthorCourseDto;

  public constructor(data: AuthorCourseDto) {
    this.data = data;
  }
}
