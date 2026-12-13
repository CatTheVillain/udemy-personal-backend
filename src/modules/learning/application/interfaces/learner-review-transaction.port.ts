import type {
  GetOwnLearnerReviewInput,
  GetOwnLearnerReviewResult,
  UpsertLearnerReviewInput,
  UpsertLearnerReviewResult,
} from '../contracts/learner-review.contracts';

export const LEARNER_REVIEW_TRANSACTION_PORT = Symbol('LearnerReviewTransactionPort');

/** Each operation keeps authorization and the own-row operation in one transaction. */
export interface LearnerReviewTransactionPort {
  getOwn(input: GetOwnLearnerReviewInput): Promise<GetOwnLearnerReviewResult>;
  upsert(input: UpsertLearnerReviewInput): Promise<UpsertLearnerReviewResult>;
}
