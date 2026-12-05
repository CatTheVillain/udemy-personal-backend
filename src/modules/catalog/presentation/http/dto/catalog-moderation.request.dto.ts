import { Transform, TransformFnParams } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  IsArray,
  Max,
  MaxLength,
  Min,
  NotContains,
} from 'class-validator';
import type { Nullable, Optional } from '#shared/types/absence.types';

export class SubmitCourseRevisionDto {}

export class ReviewCourseRevisionDto {
  @IsString()
  @IsNotEmpty()
  @Transform(({ value }: TransformFnParams) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  @IsIn(['ACCEPT', 'RETURN'])
  public readonly decision!: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  @Transform(({ value }: TransformFnParams) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  public readonly resolvedClassification?: Optional<Nullable<string>>;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  @NotContains('\u0000')
  public readonly reason?: Optional<Nullable<string>>;
}

export class PublishCourseRevisionDto {
  @IsInt()
  @Min(0)
  @Max(2147483647)
  public readonly expectedCourseVersion!: number;
}

export class RollbackMinorCorrectionDto {
  @IsInt()
  @Min(0)
  @Max(2147483647)
  public readonly expectedCourseVersion!: number;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  @NotContains('\u0000')
  public readonly reason?: Optional<Nullable<string>>;
}

export class ChangePublicVisibilityDto {
  @IsIn([
    'UNLIST',
    'RELIST',
    'RESTRICT_WHOLE_COURSE',
    'RESTRICT_AFFECTED_LESSONS',
    'RESTORE_RESTRICTION',
  ])
  public readonly action!: string;

  @IsInt()
  @Min(0)
  @Max(2147483647)
  public readonly expectedCourseVersion!: number;

  @IsOptional()
  @IsIn(['SIGNIFICANT_ERROR', 'DANGEROUS_OR_RIGHTS'])
  public readonly reason?: Optional<Nullable<string>>;

  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  public readonly affectedStableLessonIds?: Optional<readonly string[]>;
}
