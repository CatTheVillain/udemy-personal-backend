import { AuthorCourse, CatalogRevisionLifecycle } from '../../domain/catalog.types';
import type { Optional } from '#shared/types/absence.types';

export interface CatalogAuthorListQuery {
  readonly limit: number;
  readonly page: number;
  readonly search: Optional<string>;
  readonly select: Optional<string>;
  readonly sort: Optional<string>;
  readonly state: Optional<CatalogRevisionLifecycle>;
}

export interface CatalogAuthorCoursePage {
  readonly courses: readonly AuthorCourse[];
  readonly totalItems: number;
}

export type CatalogAuthorDetailOutcome =
  | { readonly kind: 'found'; readonly course: AuthorCourse }
  | { readonly kind: 'not_owner' }
  | { readonly kind: 'course_not_found' };

export type CatalogAuthorReadOutcome =
  | { readonly kind: 'instructor_required' }
  | { readonly kind: 'list'; readonly page: CatalogAuthorCoursePage }
  | CatalogAuthorDetailOutcome;

export type CatalogAuthorListOutcome =
  | { readonly kind: 'instructor_required' }
  | { readonly kind: 'list'; readonly page: CatalogAuthorCoursePage };

export type CatalogAuthorDetailReadOutcome =
  { readonly kind: 'instructor_required' } | CatalogAuthorDetailOutcome;

export interface CatalogAuthorListCommand {
  readonly actorId: string;
  readonly query: CatalogAuthorListQuery;
}

export interface CatalogAuthorDetailCommand {
  readonly actorId: string;
  readonly courseId: string;
}
