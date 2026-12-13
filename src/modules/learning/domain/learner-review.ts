import type { Nullable } from '#shared/types/absence.types';

export const LEARNER_REVIEW_BODY_MAX_LENGTH = 2000;

export type ReviewBodyValue = Nullable<string>;

export interface LearnerReviewKey {
  readonly courseId: string;
  readonly learnerId: string;
}

/** Durable private editor state, independent of the Enrollment that authorized it. */
export interface LearnerReview extends LearnerReviewKey {
  readonly id: string;
  readonly rating: number;
  readonly body: ReviewBodyValue;
  readonly createdAt: string;
  readonly updatedAt: string;
}
