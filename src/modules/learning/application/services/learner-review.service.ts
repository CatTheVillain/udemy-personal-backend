import type { LearnerReview, LearnerReviewKey } from '../../domain/learner-review';
import type {
  FoundLearnerReview,
  GetOwnLearnerReviewInput,
  GetOwnLearnerReviewResult,
  LearningCourseReviewAuthorizationPorts,
  UpsertLearnerReviewInput,
  UpsertLearnerReviewResult,
} from '../contracts/learner-review.contracts';
import type { LearnerReviewRepository } from '../interfaces/learner-review.repository';
import type { LearnerReviewTransactionPort } from '../interfaces/learner-review-transaction.port';
import { LearningAccessPolicy } from './learning-access.policy';

export interface LearnerReviewServiceDependencies {
  readonly authorization: LearningCourseReviewAuthorizationPorts;
  readonly reviews: LearnerReviewRepository;
}

/** Runs the private review operations using ports bound to the caller's transaction. */
export class LearnerReviewService implements LearnerReviewTransactionPort {
  public constructor(private readonly dependencies: LearnerReviewServiceDependencies) {}

  public async getOwn(input: GetOwnLearnerReviewInput): Promise<GetOwnLearnerReviewResult> {
    const access = await LearningAccessPolicy.resolveCourseReview(
      input,
      this.dependencies.authorization,
    );
    if (access.kind === 'DENIED') return access;

    const key: LearnerReviewKey = { courseId: access.courseId, learnerId: access.learnerId };
    const review = await this.dependencies.reviews.findOwn(key);
    return review === null ? { kind: 'NOT_FOUND' } : toFoundReview(review);
  }

  public async upsert(input: UpsertLearnerReviewInput): Promise<UpsertLearnerReviewResult> {
    const access = await LearningAccessPolicy.resolveCourseReview(
      input,
      this.dependencies.authorization,
    );
    if (access.kind === 'DENIED') return access;

    const review = await this.dependencies.reviews.upsert({
      courseId: access.courseId,
      learnerId: access.learnerId,
      rating: input.rating,
      body: input.body,
    });
    return toFoundReview(review);
  }
}

function toFoundReview(review: LearnerReview): FoundLearnerReview {
  return {
    kind: 'FOUND',
    review: {
      courseId: review.courseId,
      rating: review.rating,
      body: review.body,
      createdAt: review.createdAt,
      updatedAt: review.updatedAt,
    },
  };
}
