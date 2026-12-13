import type {
  GetOwnLearnerReviewInput,
  UpsertLearnerReviewInput,
} from '../../../application/contracts/learner-review.contracts';
import type {
  GetOwnLearnerReviewParamsDto,
  UpsertLearnerReviewParamsDto,
  UpsertLearnerReviewRequestDto,
} from '../dto/learner-review.request.dto';

export class LearnerReviewTransportMapper {
  /** Transforms text before DTO validation while preserving invalid types and explicit null. */
  public static normalizeBody(value: unknown): unknown {
    return typeof value === 'string' ? value.normalize('NFC').trim() : value;
  }

  public static toGet(
    actorId: string,
    params: GetOwnLearnerReviewParamsDto,
  ): GetOwnLearnerReviewInput {
    return { actorId, courseId: params.courseId };
  }

  public static toUpsert(
    actorId: string,
    params: UpsertLearnerReviewParamsDto,
    body: UpsertLearnerReviewRequestDto,
  ): UpsertLearnerReviewInput {
    return {
      actorId,
      courseId: params.courseId,
      rating: body.rating,
      body: body.body,
    };
  }
}
