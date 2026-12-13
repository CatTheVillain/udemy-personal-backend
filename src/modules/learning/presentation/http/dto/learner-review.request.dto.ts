import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsDefined, IsInt, IsUUID, Max, Min, Validate, ValidateIf } from 'class-validator';

import { PostgresTextLengthConstraint } from '#shared/validation/postgres-text.validation';
import {
  LEARNER_REVIEW_BODY_MAX_LENGTH,
  type ReviewBodyValue,
} from '../../../domain/learner-review';
import { LearnerReviewTransportMapper } from '../mappers/learner-review-transport.mapper';

export class GetOwnLearnerReviewParamsDto {
  @ApiProperty({ type: String, format: 'uuid' })
  @IsUUID('all')
  public readonly courseId!: string;
}

export class UpsertLearnerReviewParamsDto extends GetOwnLearnerReviewParamsDto {}

/** Both fields are required. A null body explicitly saves the review without text. */
export class UpsertLearnerReviewRequestDto {
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 5 })
  @IsDefined()
  @IsInt()
  @Min(1)
  @Max(5)
  public readonly rating!: number;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      `Use null to clear the text. After NFC normalization and trimming, text must contain ` +
      `1 to ${LEARNER_REVIEW_BODY_MAX_LENGTH} Unicode code points without NUL or unpaired surrogates.`,
  })
  @Transform(({ value }) => LearnerReviewTransportMapper.normalizeBody(value), {
    toClassOnly: true,
  })
  @ValidateIf((_request, value) => value !== null)
  @IsDefined()
  @Validate(PostgresTextLengthConstraint, [1, LEARNER_REVIEW_BODY_MAX_LENGTH])
  public readonly body!: ReviewBodyValue;
}
