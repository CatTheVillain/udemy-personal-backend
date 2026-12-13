import { LearnerReviewUnavailableError } from '../../../application/contracts/learner-review.contracts';
import type { SaveLearnerReviewInput } from '../../../application/interfaces/learner-review.repository';
import type { LearnerReview, LearnerReviewKey } from '../../../domain/learner-review';
import { LearnerReviewEntity } from '../entities/learner-review.entity';

export class LearnerReviewPersistenceMapper {
  public toInsert(input: SaveLearnerReviewInput, id: string): LearnerReviewEntity {
    const row = new LearnerReviewEntity();
    row.id = id;
    row.courseId = input.courseId;
    row.learnerId = input.learnerId;
    row.rating = input.rating;
    row.body = input.body;
    return row;
  }

  public toDomain(row: LearnerReviewEntity, key: LearnerReviewKey): LearnerReview {
    if (row.courseId !== key.courseId || row.learnerId !== key.learnerId) {
      throw new LearnerReviewUnavailableError();
    }

    try {
      return {
        id: row.id,
        courseId: row.courseId,
        learnerId: row.learnerId,
        rating: row.rating,
        body: row.body,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
    } catch {
      throw new LearnerReviewUnavailableError();
    }
  }
}
