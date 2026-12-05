import { Type } from 'class-transformer';
import {
  ArrayUnique,
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsDefined,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  NotContains,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import type { Nullable, Optional } from '#shared/types/absence.types';

export class PriceSnapshotDto {
  @IsDefined()
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  public readonly amount!: number;

  @IsString()
  @Matches(/^[A-Z]{3}$/)
  public readonly currency!: string;
}

export class LessonSnapshotDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  @NotContains('\u0000')
  public readonly title!: string;

  @IsInt()
  @Min(0)
  @Max(2147483647)
  public readonly order!: number;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  @NotContains('\u0000')
  public readonly contentProvenanceId?: Optional<Nullable<string>>;
}

export class LaterLessonSnapshotDto extends LessonSnapshotDto {
  @ValidateIf((_object: object, value: unknown) => value !== undefined)
  @IsUUID('4')
  public readonly stableLessonId?: Optional<string>;
}

export class CourseAuthoredSnapshotDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  public readonly title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  public readonly description?: Optional<Nullable<string>>;

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => PriceSnapshotDto)
  public readonly price!: PriceSnapshotDto;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ArrayUnique((lesson: Nullable<LessonSnapshotDto>) => lesson?.order)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => LessonSnapshotDto)
  public readonly lessons!: readonly LessonSnapshotDto[];
}

export class CreateCourseDto extends CourseAuthoredSnapshotDto {}

export class ReplaceInitialCandidateDto extends CourseAuthoredSnapshotDto {}

export class RequestLaterRevisionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  @NotContains('\u0000')
  public readonly title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  @NotContains('\u0000')
  public readonly description?: Optional<Nullable<string>>;

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => PriceSnapshotDto)
  public readonly price!: PriceSnapshotDto;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ArrayUnique((lesson: Nullable<LaterLessonSnapshotDto>) => lesson?.order)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => LaterLessonSnapshotDto)
  public readonly lessons!: readonly LaterLessonSnapshotDto[];

  @IsUUID('4')
  public readonly basePublishedRevisionId!: string;
}
