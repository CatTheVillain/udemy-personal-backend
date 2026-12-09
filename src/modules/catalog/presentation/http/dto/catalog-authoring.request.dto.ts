import { Transform, Type } from 'class-transformer';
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
  Validate,
  ValidateIf,
  ValidateNested,
  ValidationArguments,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import type { Nullable, Optional } from '#shared/types/absence.types';
import type { MediaSourceDeclaration } from '../../../../media/application/contracts/media-source.contracts';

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

interface CatalogMediaSourceTransformInput {
  readonly obj: LessonSnapshotDto;
}

@ValidatorConstraint({ name: 'closedCatalogMediaSource' })
class ClosedCatalogMediaSource implements ValidatorConstraintInterface {
  public validate(value: unknown, args: ValidationArguments): boolean {
    const lesson = args.object as LessonSnapshotDto;
    if (
      lesson.contentProvenanceId !== undefined ||
      value === null ||
      typeof value !== 'object' ||
      Array.isArray(value)
    )
      return false;

    const source = value as Record<string, unknown>;
    const keys = Object.keys(source);
    if (source.kind === 'NEW_TEXT') {
      return (
        keys.length === 2 &&
        keys.every((key) => key === 'kind' || key === 'markdown') &&
        typeof source.markdown === 'string'
      );
    }
    return (
      source.kind === 'NEW_FILE' &&
      keys.length === 4 &&
      keys.every(
        (key) =>
          key === 'kind' ||
          key === 'contentKind' ||
          key === 'expectedSha256' ||
          key === 'expectedByteLength',
      ) &&
      (source.contentKind === 'VIDEO' || source.contentKind === 'PDF') &&
      typeof source.expectedSha256 === 'string' &&
      /^[0-9a-f]{64}$/u.test(source.expectedSha256) &&
      typeof source.expectedByteLength === 'number' &&
      Number.isSafeInteger(source.expectedByteLength) &&
      source.expectedByteLength > 0
    );
  }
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

  // Keep the original nested keys for the closed-union validator.
  @Transform(({ obj }: CatalogMediaSourceTransformInput) => obj.mediaSource)
  @ValidateIf((_object: object, value: unknown) => value !== undefined)
  @Validate(ClosedCatalogMediaSource)
  public readonly mediaSource?: MediaSourceDeclaration;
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
