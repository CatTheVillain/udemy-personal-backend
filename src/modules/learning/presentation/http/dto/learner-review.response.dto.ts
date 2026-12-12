import { ApiProperty } from '@nestjs/swagger';

import type { LearnerReviewReadModel } from '../../../application/contracts/learner-review.contracts';
import {
  LEARNER_REVIEW_BODY_MAX_LENGTH,
  type ReviewBodyValue,
} from '../../../domain/learner-review';

export class LearnerReviewResponseDto {
  @ApiProperty({ type: String, format: 'uuid' })
  public readonly courseId: string;

  @ApiProperty({ type: 'integer', minimum: 1, maximum: 5 })
  public readonly rating: number;

  @ApiProperty({
    type: String,
    nullable: true,
    minLength: 1,
    maxLength: LEARNER_REVIEW_BODY_MAX_LENGTH,
  })
  public readonly body: ReviewBodyValue;

  @ApiProperty({ type: String, format: 'date-time' })
  public readonly createdAt: string;

  @ApiProperty({ type: String, format: 'date-time' })
  public readonly updatedAt: string;

  public constructor(review: LearnerReviewReadModel) {
    this.courseId = review.courseId;
    this.rating = review.rating;
    this.body = review.body;
    this.createdAt = review.createdAt;
    this.updatedAt = review.updatedAt;
  }
}

/** OpenAPI representation of the global JSON response envelope. */
export class LearnerReviewApiResponseDto {
  @ApiProperty({ type: LearnerReviewResponseDto })
  public readonly data!: LearnerReviewResponseDto;
}
