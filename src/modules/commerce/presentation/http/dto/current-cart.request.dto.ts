import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

export class AddCartItemDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  public readonly courseId!: string;
}

export class CourseIdParamDto {
  @IsUUID()
  public readonly courseId!: string;
}
