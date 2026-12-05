import { ApiProperty } from '@nestjs/swagger';

import { Nullable } from '#shared/types/absence.types';

export class RevisionLifecycleDto {
  @ApiProperty({ format: 'uuid' }) public readonly courseId: string;
  @ApiProperty({ format: 'uuid' }) public readonly revisionId: string;
  @ApiProperty({ enum: ['DRAFT', 'SUBMITTED', 'ACCEPTED', 'RETURNED', 'SUPERSEDED'] })
  public readonly lifecycle: string;
  @ApiProperty({ minimum: 0 }) public readonly courseVersion: number;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  public readonly submittedAt: Nullable<string>;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  public readonly reviewedAt: Nullable<string>;
  @ApiProperty({ enum: ['MINOR', 'ADDITIVE', 'SUBSTANTIAL'], nullable: true })
  public readonly resolvedClassification: Nullable<string>;

  public constructor(
    courseId: string,
    revisionId: string,
    lifecycle: string,
    courseVersion: number,
    submittedAt: Nullable<string>,
    reviewedAt: Nullable<string>,
    resolvedClassification: Nullable<string>,
  ) {
    this.courseId = courseId;
    this.revisionId = revisionId;
    this.lifecycle = lifecycle;
    this.courseVersion = courseVersion;
    this.submittedAt = submittedAt;
    this.reviewedAt = reviewedAt;
    this.resolvedClassification = resolvedClassification;
  }
}

export class RevisionLifecycleApiResponseDto {
  @ApiProperty({ type: () => RevisionLifecycleDto }) public readonly data: RevisionLifecycleDto;

  public constructor(data: RevisionLifecycleDto) {
    this.data = data;
  }
}

export class PublicationDto {
  @ApiProperty({ format: 'uuid' }) public readonly courseId: string;
  @ApiProperty({ format: 'uuid' }) public readonly publishedRevisionId: string;
  @ApiProperty({ minimum: 1 }) public readonly courseVersion: number;
  @ApiProperty({ format: 'date-time' }) public readonly publishedAt: string;

  public constructor(
    courseId: string,
    publishedRevisionId: string,
    courseVersion: number,
    publishedAt: string,
  ) {
    this.courseId = courseId;
    this.publishedRevisionId = publishedRevisionId;
    this.courseVersion = courseVersion;
    this.publishedAt = publishedAt;
  }
}

export class PublicationApiResponseDto {
  @ApiProperty({ type: () => PublicationDto }) public readonly data: PublicationDto;

  public constructor(data: PublicationDto) {
    this.data = data;
  }
}

/** Public rollback result deliberately omits the moderator, reason and prior correction. */
export class RollbackDto {
  @ApiProperty({ format: 'uuid' }) public readonly courseId: string;
  @ApiProperty({ format: 'uuid' }) public readonly restoredRevisionId: string;
  @ApiProperty({ minimum: 1 }) public readonly courseVersion: number;
  @ApiProperty({ format: 'date-time' }) public readonly rolledBackAt: string;

  public constructor(
    courseId: string,
    restoredRevisionId: string,
    courseVersion: number,
    rolledBackAt: string,
  ) {
    this.courseId = courseId;
    this.restoredRevisionId = restoredRevisionId;
    this.courseVersion = courseVersion;
    this.rolledBackAt = rolledBackAt;
  }
}

export class RollbackApiResponseDto {
  @ApiProperty({ type: () => RollbackDto }) public readonly data: RollbackDto;

  public constructor(data: RollbackDto) {
    this.data = data;
  }
}

export class PublicVisibilityDto {
  @ApiProperty({ format: 'uuid' }) public readonly courseId: string;
  @ApiProperty({ type: 'integer', minimum: 0 }) public readonly courseVersion: number;
  @ApiProperty({ enum: ['LISTED', 'UNLISTED'] }) public readonly listingState: string;
  @ApiProperty({ enum: ['NONE', 'WHOLE_COURSE', 'AFFECTED_LESSONS'] })
  public readonly restrictionScope: string;
  @ApiProperty({
    enum: [
      'UNLIST',
      'RELIST',
      'RESTRICT_WHOLE_COURSE',
      'RESTRICT_AFFECTED_LESSONS',
      'RESTORE_RESTRICTION',
    ],
  })
  public readonly action: string;

  public constructor(
    courseId: string,
    courseVersion: number,
    listingState: string,
    restrictionScope: string,
    action: string,
  ) {
    this.courseId = courseId;
    this.courseVersion = courseVersion;
    this.listingState = listingState;
    this.restrictionScope = restrictionScope;
    this.action = action;
  }
}

export class PublicVisibilityApiResponseDto {
  @ApiProperty({ type: () => PublicVisibilityDto }) public readonly data: PublicVisibilityDto;

  public constructor(data: PublicVisibilityDto) {
    this.data = data;
  }
}
