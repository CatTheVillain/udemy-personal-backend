import type { Nullable } from '#shared/types/absence.types';
import type { CatalogLearningCourseLockPort } from '../../../catalog/application/interfaces/catalog-learning-course-lock.port';
import type { CatalogLearningSnapshotPort } from '../../../catalog/application/interfaces/catalog-learning-snapshot.port';
import type { LearnerReviewKey, ReviewBodyValue } from '../../domain/learner-review';
import type { EnrollmentStatus } from '../../domain/learning.types';

export interface LearningCourseReviewAuthorizationInput {
  readonly actorId: string;
  readonly courseId: string;
}

export type GetOwnLearnerReviewInput = LearningCourseReviewAuthorizationInput;

export interface UpsertLearnerReviewInput extends LearningCourseReviewAuthorizationInput {
  readonly rating: number;
  readonly body: ReviewBodyValue;
}

export interface LearnerReviewReadModel {
  readonly courseId: string;
  readonly rating: number;
  readonly body: ReviewBodyValue;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type FindActiveReviewEnrollmentCandidatesInput = LearnerReviewKey;

export interface ReviewEnrollmentCandidate {
  readonly enrollmentId: string;
  readonly acquiredCourseRevisionId: string;
}

export interface LockActiveReviewEnrollmentInput extends LearnerReviewKey {
  readonly enrollmentId: string;
}

export interface LockedReviewEnrollment extends LockActiveReviewEnrollmentInput {
  readonly acquiredCourseRevisionId: string;
  readonly status: EnrollmentStatus;
}

/** Candidate enumeration provides hints; only the exact recheck locks an Enrollment. */
export interface LearnerReviewEnrollmentRepository {
  findActiveReviewCandidates(
    input: FindActiveReviewEnrollmentCandidatesInput,
  ): Promise<readonly ReviewEnrollmentCandidate[]>;
  lockReviewEnrollment(
    input: LockActiveReviewEnrollmentInput,
  ): Promise<Nullable<LockedReviewEnrollment>>;
}

export interface LearningCourseReviewAuthorizationPorts {
  readonly courseLock: CatalogLearningCourseLockPort;
  readonly snapshot: CatalogLearningSnapshotPort;
  readonly enrollmentRepository: LearnerReviewEnrollmentRepository;
}

export interface AuthorizedCourseReviewAuthorization extends LearnerReviewKey {
  readonly kind: 'AUTHORIZED';
  readonly selectedEnrollmentId: string;
  readonly acquiredCourseRevisionId: string;
}

export type LearnerReviewDenialCode = 'self_review_forbidden' | 'learning_review_not_allowed';

export interface DeniedCourseReviewAuthorization {
  readonly kind: 'DENIED';
  readonly code: LearnerReviewDenialCode;
}

export type ResolveCourseReviewAuthorizationResult =
  AuthorizedCourseReviewAuthorization | DeniedCourseReviewAuthorization;

export interface FoundLearnerReview {
  readonly kind: 'FOUND';
  readonly review: LearnerReviewReadModel;
}

export interface MissingOwnLearnerReview {
  readonly kind: 'NOT_FOUND';
}

export type UpsertLearnerReviewResult = FoundLearnerReview | DeniedCourseReviewAuthorization;

export type GetOwnLearnerReviewResult = UpsertLearnerReviewResult | MissingOwnLearnerReview;

/** Authoritative context or durable review state is unavailable. */
export class LearnerReviewUnavailableError extends Error {
  public constructor() {
    super('Learner review is unavailable.');
    this.name = 'LearnerReviewUnavailableError';
  }
}
