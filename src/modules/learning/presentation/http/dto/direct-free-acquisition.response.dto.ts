import { ApiProperty } from '@nestjs/swagger';
import {
  DIRECT_FREE_ACQUISITION_OUTCOMES,
  type DirectFreeAcquisitionOutcome,
} from '../../../application/contracts/direct-free-acquisition.contracts';

export class AcquireDirectFreeCourseResponseDto {
  @ApiProperty({ type: String, format: 'uuid' })
  public readonly enrollmentTarget!: string;

  @ApiProperty({ type: String, format: 'uuid' })
  public readonly courseId!: string;

  @ApiProperty({ type: String, format: 'uuid' })
  public readonly acquiredCourseRevisionId!: string;

  @ApiProperty({ enum: DIRECT_FREE_ACQUISITION_OUTCOMES })
  public readonly outcome!: DirectFreeAcquisitionOutcome;
}

export class AcquireDirectFreeCourseApiResponseDto {
  @ApiProperty({ type: AcquireDirectFreeCourseResponseDto })
  public readonly data!: AcquireDirectFreeCourseResponseDto;
}
