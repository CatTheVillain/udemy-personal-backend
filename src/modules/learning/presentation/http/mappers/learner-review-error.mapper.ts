import { HttpStatus } from '@nestjs/common';

import { PublicProblemException } from '#shared/http/public-problem.exception';
import type {
  DeniedCourseReviewAuthorization,
  MissingOwnLearnerReview,
} from '../../../application/contracts/learner-review.contracts';

type LearnerReviewFailure = DeniedCourseReviewAuthorization | MissingOwnLearnerReview;

export class LearnerReviewErrorMapper {
  public static throwFailure(result: LearnerReviewFailure): never {
    if (result.kind === 'DENIED') {
      throw new PublicProblemException(HttpStatus.FORBIDDEN, result.code);
    }
    throw new PublicProblemException(HttpStatus.NOT_FOUND, 'review_not_found');
  }
}
