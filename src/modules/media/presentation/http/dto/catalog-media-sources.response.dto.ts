import { ApiProperty } from '@nestjs/swagger';

import type {
  MediaFileKind,
  MediaSourceKind,
  MediaSourceState,
} from '../../../application/contracts/media-ingest.contracts';
import { ApiResponse } from '#shared/http/api-response';

export class CatalogMediaSourceDto {
  @ApiProperty({ format: 'uuid' })
  public readonly stableLessonId: string;

  @ApiProperty({ enum: ['VIDEO', 'PDF', 'TEXT'] })
  public readonly kind: MediaSourceKind;

  @ApiProperty({ enum: ['NOT_READY', 'READY', 'FAILED'] })
  public readonly state: MediaSourceState;

  @ApiProperty({ required: false, minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]+$' })
  public readonly operationLocator?: string;

  public constructor(
    stableLessonId: string,
    kind: MediaSourceKind,
    state: MediaSourceState,
    operationLocator?: string,
  ) {
    this.stableLessonId = stableLessonId;
    this.kind = kind;
    this.state = state;
    if (operationLocator !== undefined) this.operationLocator = operationLocator;
  }
}

export class CatalogReadyFileDto {
  @ApiProperty({ format: 'uuid' })
  public readonly stableLessonId: string;

  @ApiProperty({ enum: ['VIDEO', 'PDF'] })
  public readonly kind: MediaFileKind;

  @ApiProperty({ enum: ['READY'] })
  public readonly state = 'READY';

  public constructor(stableLessonId: string, kind: MediaFileKind) {
    this.stableLessonId = stableLessonId;
    this.kind = kind;
  }
}

export class CatalogMediaSourcesApiResponseDto extends ApiResponse<
  readonly CatalogMediaSourceDto[]
> {
  @ApiProperty({ isArray: true, type: () => CatalogMediaSourceDto })
  declare public readonly data: readonly CatalogMediaSourceDto[];
}

export class CatalogReadyFileApiResponseDto extends ApiResponse<CatalogReadyFileDto> {
  @ApiProperty({ type: () => CatalogReadyFileDto })
  declare public readonly data: CatalogReadyFileDto;
}
