import {
  AuthorCourse,
  CatalogAuthoredLesson,
  CatalogAuthoredSnapshot,
  CatalogLaterAuthoredLesson,
  CatalogLaterAuthoredSnapshot,
  CatalogReviewClassification,
  CatalogReviewDecision,
  CoursePublication,
  RevisionLifecycle,
  CatalogRestrictionReason,
  CatalogVisibilityAction,
  PublicVisibility,
  RollbackPublication,
} from '../../domain/catalog.types';
import type { Nullable } from '#shared/types/absence.types';
import type { MediaSourceDeclaration } from '../../../media/application/contracts/media-source.contracts';

export interface CatalogAuthoringLessonInput extends CatalogAuthoredLesson {
  readonly mediaSource?: MediaSourceDeclaration;
}

export interface CatalogLaterAuthoringLessonInput extends CatalogLaterAuthoredLesson {
  readonly mediaSource?: MediaSourceDeclaration;
}

export interface CatalogAuthoringSnapshotInput extends Omit<CatalogAuthoredSnapshot, 'lessons'> {
  readonly lessons: readonly CatalogAuthoringLessonInput[];
}

export interface CatalogLaterAuthoringSnapshotInput extends Omit<
  CatalogLaterAuthoredSnapshot,
  'lessons'
> {
  readonly lessons: readonly CatalogLaterAuthoringLessonInput[];
}

export interface CreateCourseCommand {
  readonly actorId: string;
  readonly snapshot: CatalogAuthoringSnapshotInput;
}

export interface ReplaceInitialCandidateCommand {
  readonly actorId: string;
  readonly courseId: string;
  readonly revisionId: string;
  readonly snapshot: CatalogAuthoringSnapshotInput;
}

export interface SubmitInitialRevisionCommand {
  readonly actorId: string;
  readonly courseId: string;
  readonly revisionId: string;
}

export interface ReviewInitialRevisionCommand {
  readonly actorId: string;
  readonly courseId: string;
  readonly revisionId: string;
  readonly decision: CatalogReviewDecision;
  readonly resolvedClassification: Nullable<CatalogReviewClassification>;
  readonly reason: Nullable<string>;
}

export interface PublishInitialRevisionCommand {
  readonly actorId: string;
  readonly courseId: string;
  readonly revisionId: string;
  readonly expectedCourseVersion: number;
}

export interface ChangePublicVisibilityCommand {
  readonly actorId: string;
  readonly courseId: string;
  readonly action: CatalogVisibilityAction;
  readonly expectedCourseVersion: number;
  readonly restrictionReason: Nullable<CatalogRestrictionReason>;
  readonly affectedStableLessonIds: readonly string[];
}

export interface RequestLaterRevisionCommand {
  readonly actorId: string;
  readonly courseId: string;
  readonly basePublishedRevisionId: string;
  readonly snapshot: CatalogLaterAuthoringSnapshotInput;
}

export interface SubmitLaterRevisionCommand {
  readonly actorId: string;
  readonly courseId: string;
  readonly revisionId: string;
}

export interface ReviewLaterRevisionCommand {
  readonly actorId: string;
  readonly courseId: string;
  readonly revisionId: string;
  readonly decision: CatalogReviewDecision;
  readonly resolvedClassification: Nullable<CatalogReviewClassification>;
  readonly reason: Nullable<string>;
}

export interface PublishLaterRevisionCommand {
  readonly actorId: string;
  readonly courseId: string;
  readonly revisionId: string;
  readonly expectedCourseVersion: number;
}

export interface RollbackMinorCorrectionCommand {
  readonly actorId: string;
  readonly courseId: string;
  readonly revisionId: string;
  readonly expectedCourseVersion: number;
  readonly reason: Nullable<string>;
}

export type ChangePublicVisibilityOutcome =
  | { readonly kind: 'visibility_changed'; readonly visibility: PublicVisibility }
  | { readonly kind: 'content_moderator_required' }
  | { readonly kind: 'course_not_found' }
  | { readonly kind: 'stale_course_version' }
  | { readonly kind: 'visibility_state_unconfirmed' }
  | { readonly kind: 'visibility_no_state_change' }
  | { readonly kind: 'visibility_restriction_not_active' }
  | { readonly kind: 'visibility_affected_lessons_invalid' };

export type CatalogAuthoringOutcome =
  | { readonly kind: 'created'; readonly course: AuthorCourse }
  | { readonly kind: 'replaced'; readonly course: AuthorCourse }
  | { readonly kind: 'instructor_required' }
  | { readonly kind: 'not_owner' }
  | { readonly kind: 'course_not_found' }
  | { readonly kind: 'revision_not_found' }
  | { readonly kind: 'initial_candidate_superseded' }
  | { readonly kind: 'media_source_invalid' };

export type CreateCourseOutcome = Exclude<CatalogAuthoringOutcome, { readonly kind: 'replaced' }>;
export type ReplaceInitialCandidateOutcome = Exclude<
  CatalogAuthoringOutcome,
  { readonly kind: 'created' }
>;

export type CatalogAuthoringFailure = Exclude<
  CatalogAuthoringOutcome,
  { readonly kind: 'created' } | { readonly kind: 'replaced' }
>;

export type SubmitInitialRevisionOutcome =
  | { readonly kind: 'submitted'; readonly revision: RevisionLifecycle }
  | { readonly kind: 'instructor_required' }
  | { readonly kind: 'not_owner' }
  | { readonly kind: 'course_not_found' }
  | { readonly kind: 'revision_not_found' }
  | { readonly kind: 'revision_not_current_draft' }
  | { readonly kind: 'stale_source' }
  | { readonly kind: 'stale_course_version' }
  | { readonly kind: 'media_source_not_ready' }
  | { readonly kind: 'media_source_unavailable' };

export type ReviewInitialRevisionOutcome =
  | { readonly kind: 'reviewed'; readonly revision: RevisionLifecycle }
  | { readonly kind: 'content_moderator_required' }
  | { readonly kind: 'self_review_forbidden' }
  | { readonly kind: 'course_not_found' }
  | { readonly kind: 'revision_not_found' }
  | { readonly kind: 'revision_not_current_submitted' }
  | { readonly kind: 'stale_source' }
  | { readonly kind: 'stale_course_version' };

export type PublishInitialRevisionOutcome =
  | { readonly kind: 'published'; readonly publication: CoursePublication }
  | { readonly kind: 'content_moderator_required' }
  | { readonly kind: 'self_review_forbidden' }
  | { readonly kind: 'course_not_found' }
  | { readonly kind: 'revision_not_found' }
  | { readonly kind: 'revision_not_current_accepted' }
  | { readonly kind: 'stale_source' }
  | { readonly kind: 'stale_course_version' };

export type RequestLaterRevisionOutcome =
  | { readonly kind: 'requested'; readonly revision: RevisionLifecycle }
  | CatalogAuthoringFailure
  | { readonly kind: 'stale_source' }
  | { readonly kind: 'stale_course_version' };

export type SubmitLaterRevisionOutcome = SubmitInitialRevisionOutcome;
export type ReviewLaterRevisionOutcome = ReviewInitialRevisionOutcome;
export type PublishLaterRevisionOutcome = PublishInitialRevisionOutcome;
export type RollbackMinorCorrectionOutcome =
  | { readonly kind: 'rolled_back'; readonly publication: RollbackPublication }
  | { readonly kind: 'content_moderator_required' }
  | { readonly kind: 'self_review_forbidden' }
  | { readonly kind: 'course_not_found' }
  | { readonly kind: 'revision_not_found' }
  | { readonly kind: 'revision_not_current_accepted' }
  | { readonly kind: 'rollback_source_mismatch' }
  | { readonly kind: 'stale_course_version' };
