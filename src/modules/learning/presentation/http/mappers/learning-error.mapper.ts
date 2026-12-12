import { HttpStatus } from '@nestjs/common';

import { PublicProblemException } from '#shared/http/public-problem.exception';
import type { LearningAccessDenied } from '../../../application/contracts/learning-access.contracts';

export class LearningErrorMapper {
  public static throwDenial(result: LearningAccessDenied): never {
    switch (result.denial) {
      case 'TARGET_HIDDEN':
        throw new PublicProblemException(HttpStatus.NOT_FOUND, 'LEARNING_TARGET_NOT_FOUND');
      case 'MEMBERSHIP_DENIED':
        throw new PublicProblemException(HttpStatus.NOT_FOUND, 'LESSON_NOT_AVAILABLE');
      case 'RESTRICTION_DENIED':
        throw new PublicProblemException(HttpStatus.FORBIDDEN, 'LEARNING_ACCESS_DENIED');
    }
  }
}
