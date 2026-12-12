import type { LearnerReviewReadModel } from '../../../application/contracts/learner-review.contracts';
import { LearnerReviewResponseDto } from '../dto/learner-review.response.dto';

export class LearnerReviewResponseMapper {
  public static toResponse(review: LearnerReviewReadModel): LearnerReviewResponseDto {
    return new LearnerReviewResponseDto(review);
  }
}
