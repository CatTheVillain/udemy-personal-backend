import { AuthorCourse, CatalogAuthoredSnapshot } from '../../domain/catalog.types';

export interface CreateCourseCommand {
  readonly actorId: string;
  readonly snapshot: CatalogAuthoredSnapshot;
}

export interface ReplaceInitialCandidateCommand {
  readonly actorId: string;
  readonly courseId: string;
  readonly revisionId: string;
  readonly snapshot: CatalogAuthoredSnapshot;
}

export type CatalogAuthoringOutcome =
  | { readonly kind: 'created'; readonly course: AuthorCourse }
  | { readonly kind: 'replaced'; readonly course: AuthorCourse }
  | { readonly kind: 'instructor_required' }
  | { readonly kind: 'not_owner' }
  | { readonly kind: 'course_not_found' }
  | { readonly kind: 'revision_not_found' }
  | { readonly kind: 'initial_candidate_superseded' };

export type CreateCourseOutcome = Exclude<CatalogAuthoringOutcome, { readonly kind: 'replaced' }>;
export type ReplaceInitialCandidateOutcome = Exclude<
  CatalogAuthoringOutcome,
  { readonly kind: 'created' }
>;

export type CatalogAuthoringFailure = Exclude<
  CatalogAuthoringOutcome,
  { readonly kind: 'created' } | { readonly kind: 'replaced' }
>;
