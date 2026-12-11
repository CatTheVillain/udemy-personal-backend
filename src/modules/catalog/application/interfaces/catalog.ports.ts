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
  RequestLaterRevisionCommand,
  RequestLaterRevisionOutcome,
  SubmitLaterRevisionCommand,
  SubmitLaterRevisionOutcome,
  ReviewLaterRevisionCommand,
  ReviewLaterRevisionOutcome,
  PublishLaterRevisionCommand,
  PublishLaterRevisionOutcome,
  RollbackMinorCorrectionCommand,
  RollbackMinorCorrectionOutcome,
} from '../contracts/catalog-authoring.contracts';
import { AuthorCourse } from '../../domain/catalog.types';
import type { PreparedMediaSource } from '../../../media/application/contracts/media-source.contracts';
import { CatalogAuthorReadPort } from './catalog-author-read.port';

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
  createInitial(
    command: CreateCourseCommand,
    sources?: ReadonlyMap<number, PreparedMediaSource>,
  ): Promise<AuthorCourse>;
  replaceInitial(
    command: ReplaceInitialCandidateCommand,
    sources?: ReadonlyMap<number, PreparedMediaSource>,
  ): Promise<ReplaceInitialCandidateResult>;
  submitInitial(command: SubmitInitialRevisionCommand): Promise<SubmitInitialRevisionOutcome>;
  reviewInitial(command: ReviewInitialRevisionCommand): Promise<ReviewInitialRevisionOutcome>;
  publishInitial(command: PublishInitialRevisionCommand): Promise<PublishInitialRevisionOutcome>;
  requestLater(
    command: RequestLaterRevisionCommand,
    sources?: ReadonlyMap<number, PreparedMediaSource>,
  ): Promise<RequestLaterRevisionOutcome>;
  submitLater(command: SubmitLaterRevisionCommand): Promise<SubmitLaterRevisionOutcome>;
  reviewLater(command: ReviewLaterRevisionCommand): Promise<ReviewLaterRevisionOutcome>;
  publishLater(command: PublishLaterRevisionCommand): Promise<PublishLaterRevisionOutcome>;
  rollbackMinor(command: RollbackMinorCorrectionCommand): Promise<RollbackMinorCorrectionOutcome>;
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

export interface CatalogReadInstructorAuthorizationPort {
  hasCurrentInstructorRight(actorId: string): Promise<boolean>;
}

export interface CatalogReadTransactionScope {
  readonly authorReads: CatalogAuthorReadPort;
  readonly instructorAuthorization: CatalogReadInstructorAuthorizationPort;
}

export interface CatalogReadTransactionWork<Result> {
  execute(scope: CatalogReadTransactionScope): Promise<Result>;
}

export interface CatalogTransactionWork<Result> {
  execute(scope: CatalogTransactionScope): Promise<Result>;
}

export interface CatalogTransactionPort {
  run<Result>(work: CatalogTransactionWork<Result>): Promise<Result>;
  runRead<Result>(work: CatalogReadTransactionWork<Result>): Promise<Result>;
}
