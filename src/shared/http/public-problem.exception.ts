import { HttpException, HttpStatus } from '@nestjs/common';

export type PublicProblemCode =
  | 'validation_error'
  | 'authentication_required'
  | 'CSRF_INVALID'
  | 'credentials_invalid'
  | 'password_reset_token_invalid'
  | 'registration_rate_limited'
  | 'login_rate_limited'
  | 'password_work_rate_limited'
  | 'password_work_busy'
  | 'password_work_unavailable'
  | 'throttle_busy'
  | 'throttle_capacity_unavailable'
  | 'csrf_bootstrap_rate_limited'
  | 'csrf_bootstrap_unavailable'
  | 'csrf_bootstrap_busy'
  | 'csrf_bootstrap_capacity_unavailable'
  | 'catalog_instructor_required'
  | 'catalog_moderator_required'
  | 'catalog_not_owner'
  | 'catalog_self_review_forbidden'
  | 'course_not_found'
  | 'revision_not_found'
  | 'INITIAL_CANDIDATE_SUPERSEDED'
  | 'REVISION_NOT_CURRENT_DRAFT'
  | 'REVISION_NOT_CURRENT_SUBMITTED'
  | 'REVISION_NOT_CURRENT_ACCEPTED'
  | 'STALE_SOURCE'
  | 'STALE_COURSE_VERSION'
  | 'MEDIA_SOURCE_DRAFT_CONFLICT'
  | 'MEDIA_SOURCE_BUSY'
  | 'MEDIA_SOURCE_NOT_READY'
  | 'MEDIA_SOURCE_UNAVAILABLE'
  | 'ROLLBACK_SOURCE_MISMATCH'
  | 'VISIBILITY_STATE_UNCONFIRMED'
  | 'VISIBILITY_NO_STATE_CHANGE'
  | 'VISIBILITY_RESTRICTION_NOT_ACTIVE'
  | 'VISIBILITY_AFFECTED_LESSONS_INVALID'
  | 'catalog_not_public'
  | 'LEARNING_ACCESS_DENIED'
  | 'LEARNING_TARGET_NOT_FOUND'
  | 'LESSON_NOT_AVAILABLE'
  | 'PROGRESS_STATE_CONFLICT'
  | 'cart_not_found'
  | 'cart_item_not_found'
  | 'cart_item_exists'
  | 'cart_empty'
  | 'order_course_not_found'
  | 'course_not_purchasable'
  | 'catalog_snapshot_unavailable'
  | 'funding_account_unavailable'
  | 'currency_mismatch'
  | 'insufficient_funds'
  | 'order_total_out_of_range'
  | 'idempotency_key_conflict'
  | 'idempotency_key_busy'
  | 'ACQUISITION_BINDING_CONFLICT';

export class PublicProblemException extends HttpException {
  public constructor(
    status: HttpStatus,
    public readonly code: PublicProblemCode,
  ) {
    super(code, status);
  }
}
