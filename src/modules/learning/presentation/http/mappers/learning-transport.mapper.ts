import { BadRequestException } from '@nestjs/common';
import type { Request } from 'express';

import type {
  LearningLessonTargetInput,
  LearningTargetInput,
} from '../../../application/contracts/learning-access.contracts';
import type { SetLessonProgressInput } from '../../../application/contracts/lesson-progress.contracts';
import type { ListMyLearningInput } from '../../../application/contracts/my-learning.contracts';
import type {
  EnrollmentTargetParamDto,
  MyLearningQueryDto,
  SetLessonProgressRequestDto,
  StableLessonParamDto,
} from '../dto/learning.request.dto';

export class LearningTransportMapper {
  public static toList(actorId: string, query: MyLearningQueryDto): ListMyLearningInput {
    return { actorId, page: query.page ?? 1, limit: query.limit ?? 20 };
  }

  public static toTarget(actorId: string, params: EnrollmentTargetParamDto): LearningTargetInput {
    return { actorId, enrollmentTarget: params.enrollmentTarget };
  }

  public static toLessonTarget(
    actorId: string,
    params: StableLessonParamDto,
  ): LearningLessonTargetInput {
    return {
      ...this.toTarget(actorId, params),
      stableLessonId: params.stableLessonId,
    };
  }

  public static toSetProgress(
    actorId: string,
    params: StableLessonParamDto,
    body: SetLessonProgressRequestDto,
  ): SetLessonProgressInput {
    return { ...this.toLessonTarget(actorId, params), completed: body.completed };
  }

  public static requireNoQuery(request: Request): void {
    if (request.originalUrl.includes('?')) throw new BadRequestException();
  }

  public static requireNoBody(request: Request): void {
    const length = request.headers['content-length'];
    if (
      request.headers['transfer-encoding'] !== undefined ||
      (length !== undefined && length !== '0')
    ) {
      throw new BadRequestException();
    }
  }
}
