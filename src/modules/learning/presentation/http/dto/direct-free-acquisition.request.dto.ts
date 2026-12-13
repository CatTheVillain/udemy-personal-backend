import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

export class AcquireDirectFreeCourseRequestDto {
  @ApiProperty({ type: String, format: 'uuid' })
  @IsUUID('all')
  public readonly courseId!: string;
}
