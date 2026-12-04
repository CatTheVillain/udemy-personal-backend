import {
  CatalogAuthorCoursePage,
  CatalogAuthorListQuery,
} from '../../../application/contracts/catalog-author-read.contracts';
import { AuthorCourse } from '../../../domain/catalog.types';
import {
  AuthorCourseDetailResponseDto,
  AuthorCourseListResponseDto,
  AuthorCoursePaginationLinksDto,
  AuthorCoursePaginationMetaDto,
} from '../dto/catalog-author-read.response.dto';
import { CatalogAuthoringResponseMapper } from './catalog-authoring.response-mapper';

export class CatalogAuthorReadResponseMapper {
  public static toDetailResponse(course: AuthorCourse): AuthorCourseDetailResponseDto {
    return new AuthorCourseDetailResponseDto(CatalogAuthoringResponseMapper.toDto(course));
  }

  public static toListResponse(
    page: CatalogAuthorCoursePage,
    query: CatalogAuthorListQuery,
  ): AuthorCourseListResponseDto {
    const totalPages = page.totalItems === 0 ? 0 : Math.ceil(page.totalItems / query.limit);
    return new AuthorCourseListResponseDto(
      page.courses.map((course) => CatalogAuthoringResponseMapper.toDto(course)),
      new AuthorCoursePaginationMetaDto(query.page, query.limit, page.totalItems, totalPages),
      this.toLinks(query, totalPages),
    );
  }

  private static toLinks(
    query: CatalogAuthorListQuery,
    totalPages: number,
  ): AuthorCoursePaginationLinksDto {
    const current = createLink(query, query.page);
    if (totalPages === 0) return new AuthorCoursePaginationLinksDto(current);
    const lastPage = totalPages;
    const first = createLink(query, 1);
    const last = createLink(query, lastPage);
    const previous =
      query.page > 1 ? createLink(query, Math.min(query.page - 1, lastPage)) : undefined;
    const next = query.page < lastPage ? createLink(query, query.page + 1) : undefined;
    return new AuthorCoursePaginationLinksDto(current, first, last, previous, next);
  }
}

function createLink(query: CatalogAuthorListQuery, page: number): string {
  const params = new URLSearchParams();
  params.set('page', String(page));
  params.set('limit', String(query.limit));
  if (query.search !== undefined) params.set('search', query.search);
  if (query.state !== undefined) params.set('state', query.state);
  if (query.sort !== undefined) params.set('sort', query.sort);
  if (query.select !== undefined) params.set('select', query.select);
  return `/api/v1/courses?${params.toString()}`;
}
