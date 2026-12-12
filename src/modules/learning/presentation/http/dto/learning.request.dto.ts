import { Transform } from 'class-transformer';
import { IsBoolean, IsDefined, IsInt, IsUUID, Max, Min, ValidateIf } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class EnrollmentTargetParamDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID('all')
  public readonly enrollmentTarget!: string;
}

export class StableLessonParamDto extends EnrollmentTargetParamDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID('all')
  public readonly stableLessonId!: string;
}

export class SetLessonProgressRequestDto {
  @ApiProperty({ type: Boolean })
  @IsDefined()
  @IsBoolean()
  public readonly completed!: boolean;
}

export class MyLearningQueryDto {
  @Transform(({ value }) => decimalInteger(value))
  @ValidateIf((_query, value) => value !== undefined)
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  public readonly page?: number;

  @Transform(({ value }) => decimalInteger(value))
  @ValidateIf((_query, value) => value !== undefined)
  @IsInt()
  @Min(1)
  @Max(50)
  public readonly limit?: number;
}

function decimalInteger(value: unknown): unknown {
  return typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : value;
}
