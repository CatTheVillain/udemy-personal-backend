import {
  ArgumentsHost,
  BadRequestException,
  Catch,
  ExceptionFilter,
  HttpStatus,
} from '@nestjs/common';

import {
  PublishInitialRevisionOutcome,
  ChangePublicVisibilityOutcome,
  ReviewInitialRevisionOutcome,
  SubmitInitialRevisionOutcome,
  RollbackMinorCorrectionOutcome,
} from '../../../application/contracts/catalog-authoring.contracts';
import { PublicProblemException } from '#shared/http/public-problem.exception';
import { ProblemDetailsFilter } from '#shared/http/problem-details.filter';

type CatalogModerationFailure = Exclude<
  | SubmitInitialRevisionOutcome
  | ReviewInitialRevisionOutcome
  | PublishInitialRevisionOutcome
  | ChangePublicVisibilityOutcome
  | RollbackMinorCorrectionOutcome,
  | { readonly kind: 'submitted' }
  | { readonly kind: 'reviewed' }
  | { readonly kind: 'published' }
  | { readonly kind: 'visibility_changed' }
  | { readonly kind: 'rolled_back' }
>;

export function throwCatalogModerationFailure(outcome: CatalogModerationFailure): never {
  switch (outcome.kind) {
    case 'instructor_required':
      throw new PublicProblemException(HttpStatus.FORBIDDEN, 'catalog_instructor_required');
    case 'content_moderator_required':
      throw new PublicProblemException(HttpStatus.FORBIDDEN, 'catalog_moderator_required');
    case 'not_owner':
      throw new PublicProblemException(HttpStatus.FORBIDDEN, 'catalog_not_owner');
    case 'self_review_forbidden':
      throw new PublicProblemException(HttpStatus.FORBIDDEN, 'catalog_self_review_forbidden');
    case 'course_not_found':
      throw new PublicProblemException(HttpStatus.NOT_FOUND, 'course_not_found');
    case 'revision_not_found':
      throw new PublicProblemException(HttpStatus.NOT_FOUND, 'revision_not_found');
    case 'media_source_not_ready':
      throw new PublicProblemException(HttpStatus.CONFLICT, 'MEDIA_SOURCE_NOT_READY');
    case 'media_source_unavailable':
      throw new PublicProblemException(HttpStatus.SERVICE_UNAVAILABLE, 'MEDIA_SOURCE_UNAVAILABLE');
    case 'revision_not_current_draft':
      throw new PublicProblemException(HttpStatus.CONFLICT, 'REVISION_NOT_CURRENT_DRAFT');
    case 'revision_not_current_submitted':
      throw new PublicProblemException(HttpStatus.CONFLICT, 'REVISION_NOT_CURRENT_SUBMITTED');
    case 'revision_not_current_accepted':
      throw new PublicProblemException(HttpStatus.CONFLICT, 'REVISION_NOT_CURRENT_ACCEPTED');
    case 'stale_source':
      throw new PublicProblemException(HttpStatus.CONFLICT, 'STALE_SOURCE');
    case 'rollback_source_mismatch':
      throw new PublicProblemException(HttpStatus.CONFLICT, 'ROLLBACK_SOURCE_MISMATCH');
    case 'stale_course_version':
      throw new PublicProblemException(HttpStatus.CONFLICT, 'STALE_COURSE_VERSION');
    case 'visibility_state_unconfirmed':
      throw new PublicProblemException(HttpStatus.CONFLICT, 'VISIBILITY_STATE_UNCONFIRMED');
    case 'visibility_no_state_change':
      throw new PublicProblemException(HttpStatus.CONFLICT, 'VISIBILITY_NO_STATE_CHANGE');
    case 'visibility_restriction_not_active':
      throw new PublicProblemException(HttpStatus.CONFLICT, 'VISIBILITY_RESTRICTION_NOT_ACTIVE');
    case 'visibility_affected_lessons_invalid':
      throw new PublicProblemException(HttpStatus.CONFLICT, 'VISIBILITY_AFFECTED_LESSONS_INVALID');
  }
}

/** Maps DTO and empty-command validation only for Catalog moderation transport methods. */
@Catch(BadRequestException)
export class CatalogModerationValidationFilter implements ExceptionFilter {
  public catch(_exception: BadRequestException, host: ArgumentsHost): void {
    new ProblemDetailsFilter().catch(
      new PublicProblemException(HttpStatus.BAD_REQUEST, 'validation_error'),
      host,
    );
  }
}
