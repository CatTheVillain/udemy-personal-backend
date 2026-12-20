import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsDefined,
  IsIn,
  IsInt,
  IsString,
  IsUUID,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { ValidateBy } from 'class-validator';
import {
  isOrganizationVersion,
  MAX_ORGANIZATION_VERSION,
} from '../../../application/contracts/learning-organization.contracts';
import { ENROLLMENT_ORGANIZATION_STATES } from '../../../domain/learning.types';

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
  @IsIn(ENROLLMENT_ORGANIZATION_STATES)
  @IsString()
  @ValidateIf((_query, value) => value !== undefined)
  public readonly organizationState?: 'ACTIVE' | 'ARCHIVED';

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

export class SetEnrollmentOrganizationRequestDto {
  @ApiProperty({ enum: ENROLLMENT_ORGANIZATION_STATES })
  @IsIn(ENROLLMENT_ORGANIZATION_STATES)
  @IsString()
  public readonly organizationState!: 'ACTIVE' | 'ARCHIVED';

  @ApiProperty({
    pattern: '^(?:0|[1-9][0-9]{0,18})$',
    description: `A canonical non-negative decimal no greater than ${MAX_ORGANIZATION_VERSION}.`,
  })
  @IsString()
  @IsDefined()
  @ValidateBy({
    name: 'isOrganizationVersion',
    validator: { validate: isOrganizationVersion },
  })
  public readonly expectedOrganizationVersion!: string;
}

function decimalInteger(value: unknown): unknown {
  return typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : value;
}
