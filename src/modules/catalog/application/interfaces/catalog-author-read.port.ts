import {
  CatalogAuthorCoursePage,
  CatalogAuthorDetailOutcome,
  CatalogAuthorListQuery,
} from '../contracts/catalog-author-read.contracts';

export const CATALOG_AUTHOR_READ_PORT = Symbol('CatalogAuthorReadPort');

export interface CatalogAuthorReadPort {
  findByCourseId(actorId: string, courseId: string): Promise<CatalogAuthorDetailOutcome>;
  list(actorId: string, query: CatalogAuthorListQuery): Promise<CatalogAuthorCoursePage>;
}
