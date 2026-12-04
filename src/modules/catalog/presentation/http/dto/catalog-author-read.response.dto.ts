import { ApiProperty } from '@nestjs/swagger';

import { AuthorCourseDto } from './catalog-authoring.response.dto';
import {
  ApiResponse,
  PaginatedApiResponse,
  PaginationLinks,
  PaginationMeta,
} from '#shared/http/api-response';

export class AuthorCoursePaginationMetaDto extends PaginationMeta {
  @ApiProperty({ type: 'integer', minimum: 1 }) declare public readonly currentPage: number;
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 50 })
  declare public readonly itemsPerPage: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) declare public readonly totalItems: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) declare public readonly totalPages: number;
}

export class AuthorCoursePaginationLinksDto extends PaginationLinks {
  @ApiProperty() declare public readonly current: string;
  @ApiProperty({ required: false }) declare public readonly first?: string;
  @ApiProperty({ required: false }) declare public readonly previous?: string;
  @ApiProperty({ required: false }) declare public readonly next?: string;
  @ApiProperty({ required: false }) declare public readonly last?: string;
}

export class AuthorCourseListResponseDto extends PaginatedApiResponse<AuthorCourseDto> {
  @ApiProperty({ isArray: true, type: () => AuthorCourseDto })
  declare public readonly data: AuthorCourseDto[];
  @ApiProperty({ type: () => AuthorCoursePaginationMetaDto })
  declare public readonly meta: AuthorCoursePaginationMetaDto;
  @ApiProperty({ type: () => AuthorCoursePaginationLinksDto })
  declare public readonly links: AuthorCoursePaginationLinksDto;

  public constructor(data: AuthorCourseDto[], meta: PaginationMeta, links: PaginationLinks) {
    super(data, meta, links);
  }
}

export class AuthorCourseDetailResponseDto extends ApiResponse<AuthorCourseDto> {
  @ApiProperty({ type: () => AuthorCourseDto }) declare public readonly data: AuthorCourseDto;

  public constructor(data: AuthorCourseDto) {
    super(data);
  }
}
