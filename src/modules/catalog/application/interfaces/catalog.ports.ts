import {
  CreateCourseCommand,
  ChangePublicVisibilityCommand,
  ChangePublicVisibilityOutcome,
  PublishInitialRevisionCommand,
  ReplaceInitialCandidateCommand,
  PublishInitialRevisionOutcome,
  ReviewInitialRevisionCommand,
  ReviewInitialRevisionOutcome,
  SubmitInitialRevisionCommand,
  SubmitInitialRevisionOutcome,
} from '../contracts/catalog-authoring.contracts';
import { AuthorCourse } from '../../domain/catalog.types';

export const CATALOG_TRANSACTION_PORT = Symbol('CatalogTransactionPort');

export interface InstructorAuthorizationPort {
  hasInstructorRight(actorId: string): Promise<boolean>;
}

export interface ContentModeratorAuthorizationPort {
  hasContentModeratorRight(actorId: string): Promise<boolean>;
}

export type ReplaceInitialCandidateResult =
  | { readonly kind: 'replaced'; readonly course: AuthorCourse }
  | { readonly kind: 'not_owner' }
  | { readonly kind: 'course_not_found' }
  | { readonly kind: 'revision_not_found' }
  | { readonly kind: 'initial_candidate_superseded' };

export interface CatalogAuthoringRepositoryPort {
  createInitial(command: CreateCourseCommand): Promise<AuthorCourse>;
  replaceInitial(command: ReplaceInitialCandidateCommand): Promise<ReplaceInitialCandidateResult>;
  submitInitial(command: SubmitInitialRevisionCommand): Promise<SubmitInitialRevisionOutcome>;
  reviewInitial(command: ReviewInitialRevisionCommand): Promise<ReviewInitialRevisionOutcome>;
  publishInitial(command: PublishInitialRevisionCommand): Promise<PublishInitialRevisionOutcome>;
}

export interface CatalogPublicVisibilityRepositoryPort {
  change(command: ChangePublicVisibilityCommand): Promise<ChangePublicVisibilityOutcome>;
}

export interface CatalogTransactionScope {
  readonly instructorAuthorization: InstructorAuthorizationPort;
  readonly contentModeratorAuthorization: ContentModeratorAuthorizationPort;
  readonly authoring: CatalogAuthoringRepositoryPort;
  readonly publicVisibility: CatalogPublicVisibilityRepositoryPort;
}

export interface CatalogTransactionWork<Result> {
  execute(scope: CatalogTransactionScope): Promise<Result>;
}

export interface CatalogTransactionPort {
  run<Result>(work: CatalogTransactionWork<Result>): Promise<Result>;
}
