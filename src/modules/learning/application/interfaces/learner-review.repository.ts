import type { Nullable } from '#shared/types/absence.types';
import type { LearnerReview, LearnerReviewKey, ReviewBodyValue } from '../../domain/learner-review';

export interface SaveLearnerReviewInput extends LearnerReviewKey {
  readonly rating: number;
  readonly body: ReviewBodyValue;
}

/** These operations require the actor/course key established by review authorization. */
export interface LearnerReviewRepository {
  findOwn(input: LearnerReviewKey): Promise<Nullable<LearnerReview>>;
  upsert(input: SaveLearnerReviewInput): Promise<LearnerReview>;
}
