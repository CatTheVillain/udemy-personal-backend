import { ApiProperty } from '@nestjs/swagger';

import { ApiResponse } from '#shared/http/api-response';
import type { Nullable } from '#shared/types/absence.types';

export class PublicCatalogPriceDto {
  @ApiProperty({ type: 'integer', minimum: 0 }) public readonly amount: number;
  @ApiProperty({ pattern: '^[A-Z]{3}$' }) public readonly currency: string;

  public constructor(amount: number, currency: string) {
    this.amount = amount;
    this.currency = currency;
  }
}

export class PublicCatalogCurriculumItemDto {
  @ApiProperty() public readonly title: string;
  @ApiProperty({ type: 'integer', minimum: 0 }) public readonly order: number;

  public constructor(title: string, order: number) {
    this.title = title;
    this.order = order;
  }
}

export class PublicCatalogItemDto {
  @ApiProperty({ format: 'uuid' }) public readonly courseId: string;
  @ApiProperty() public readonly title: string;
  @ApiProperty({ nullable: true, type: String }) public readonly summary: Nullable<string>;
  @ApiProperty({ type: () => PublicCatalogPriceDto }) public readonly price: PublicCatalogPriceDto;
  @ApiProperty({ format: 'date-time' }) public readonly publishedAt: string;
  @ApiProperty({ isArray: true, type: () => PublicCatalogCurriculumItemDto })
  public readonly curriculum: readonly PublicCatalogCurriculumItemDto[];

  public constructor(
    courseId: string,
    title: string,
    summary: Nullable<string>,
    price: PublicCatalogPriceDto,
    publishedAt: string,
    curriculum: readonly PublicCatalogCurriculumItemDto[],
  ) {
    this.courseId = courseId;
    this.title = title;
    this.summary = summary;
    this.price = price;
    this.publishedAt = publishedAt;
    this.curriculum = curriculum;
  }
}

export class PublicCatalogMetaDto {
  @ApiProperty({ type: 'integer', minimum: 1 }) public readonly page: number;
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 50 }) public readonly limit: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) public readonly totalPages: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) public readonly totalItems: number;

  public constructor(page: number, limit: number, totalPages: number, totalItems: number) {
    this.page = page;
    this.limit = limit;
    this.totalPages = totalPages;
    this.totalItems = totalItems;
  }
}

export class PublicCatalogLinksDto {
  @ApiProperty() public readonly self: string;
  @ApiProperty() public readonly first: string;
  @ApiProperty() public readonly last: string;
  @ApiProperty({ type: String, nullable: true }) public readonly previous: Nullable<string>;
  @ApiProperty({ type: String, nullable: true }) public readonly next: Nullable<string>;

  public constructor(
    self: string,
    first: string,
    last: string,
    previous: Nullable<string>,
    next: Nullable<string>,
  ) {
    this.self = self;
    this.first = first;
    this.last = last;
    this.previous = previous;
    this.next = next;
  }
}

export class PublicCatalogListResponseDto extends ApiResponse<readonly PublicCatalogItemDto[]> {
  @ApiProperty({ isArray: true, type: () => PublicCatalogItemDto })
  declare public readonly data: readonly PublicCatalogItemDto[];
  @ApiProperty({ type: () => PublicCatalogMetaDto }) public readonly meta: PublicCatalogMetaDto;
  @ApiProperty({ type: () => PublicCatalogLinksDto }) public readonly links: PublicCatalogLinksDto;

  public constructor(
    data: readonly PublicCatalogItemDto[],
    meta: PublicCatalogMetaDto,
    links: PublicCatalogLinksDto,
  ) {
    super(data);
    this.meta = meta;
    this.links = links;
  }
}

export class PublicCatalogDetailResponseDto extends ApiResponse<PublicCatalogItemDto> {
  @ApiProperty({ type: () => PublicCatalogItemDto })
  declare public readonly data: PublicCatalogItemDto;

  public constructor(data: PublicCatalogItemDto) {
    super(data);
  }
}
