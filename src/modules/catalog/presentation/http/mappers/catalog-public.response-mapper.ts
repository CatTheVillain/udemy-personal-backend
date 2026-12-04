import {
  PublicCatalogItem,
  PublicCatalogListQuery,
  PublicCatalogPage,
} from '../../../application/contracts/catalog-public-read.contracts';
import {
  PublicCatalogCurriculumItemDto,
  PublicCatalogDetailResponseDto,
  PublicCatalogItemDto,
  PublicCatalogLinksDto,
  PublicCatalogListResponseDto,
  PublicCatalogMetaDto,
  PublicCatalogPriceDto,
} from '../dto/catalog-public.response.dto';

export class CatalogPublicResponseMapper {
  public static toDetailResponse(item: PublicCatalogItem): PublicCatalogDetailResponseDto {
    return new PublicCatalogDetailResponseDto(this.toItem(item));
  }

  public static toListResponse(
    page: PublicCatalogPage,
    query: PublicCatalogListQuery,
  ): PublicCatalogListResponseDto {
    const totalPages = Math.ceil(page.totalItems / query.limit);
    return new PublicCatalogListResponseDto(
      page.items.map((item) => this.toItem(item)),
      new PublicCatalogMetaDto(query.page, query.limit, totalPages, page.totalItems),
      links(query, totalPages),
    );
  }

  private static toItem(item: PublicCatalogItem): PublicCatalogItemDto {
    return new PublicCatalogItemDto(
      item.courseId,
      item.title,
      null,
      new PublicCatalogPriceDto(item.price.amount, item.price.currency),
      item.publishedAt.toISOString(),
      item.curriculum.map(
        (lesson) => new PublicCatalogCurriculumItemDto(lesson.title, lesson.order),
      ),
    );
  }
}

function links(query: PublicCatalogListQuery, totalPages: number): PublicCatalogLinksDto {
  const link = (page: number): string => `/api/v1/catalog?${queryString(query, page)}`;
  const self = link(query.page);
  if (totalPages === 0) return new PublicCatalogLinksDto(self, link(1), link(1), null, null);
  const last = link(totalPages);
  if (query.page > totalPages) return new PublicCatalogLinksDto(self, link(1), last, last, null);
  return new PublicCatalogLinksDto(
    self,
    link(1),
    last,
    query.page === 1 ? null : link(query.page - 1),
    query.page === totalPages ? null : link(query.page + 1),
  );
}

function queryString(query: PublicCatalogListQuery, page: number): string {
  const params = new URLSearchParams();
  params.set('page', String(page));
  params.set('limit', String(query.limit));
  if (query.search !== null) params.set('search', query.search);
  if (query.priceMin !== null) params.set('filter[priceMin]', String(query.priceMin));
  if (query.priceMax !== null) params.set('filter[priceMax]', String(query.priceMax));
  if (query.currency !== null) params.set('filter[currency]', query.currency);
  if (query.sort !== null) params.set('sort', query.sort);
  if (query.select !== null) params.set('select', query.select);
  return params.toString();
}
