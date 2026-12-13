import { BadRequestException } from '@nestjs/common';
import type { Request } from 'express';
import { isUuid } from '#shared/validation/uuid.validation';
import type {
  AcquireDirectFreeCourseInput,
  DirectFreeTerminalRequest,
} from '../../../application/contracts/direct-free-acquisition.contracts';
import type { AcquireDirectFreeCourseRequestDto } from '../dto/direct-free-acquisition.request.dto';
import type { AcquireDirectFreeCourseResponseDto } from '../dto/direct-free-acquisition.response.dto';
import { LearningTransportMapper } from './learning-transport.mapper';

export class DirectFreeAcquisitionTransportMapper {
  public static readIdempotencyKey(request: Request): string {
    LearningTransportMapper.requireNoQuery(request);
    const fields = request.headersDistinct['idempotency-key'];
    const key = fields?.[0];
    if (fields?.length !== 1 || !isUuid(key) || key.length !== 36) {
      throw new BadRequestException();
    }
    return key.toLowerCase();
  }

  public static toInput(
    learnerId: string,
    body: AcquireDirectFreeCourseRequestDto,
    idempotencyKey: string,
  ): AcquireDirectFreeCourseInput {
    return {
      learnerId: learnerId.toLowerCase(),
      courseId: body.courseId.toLowerCase(),
      idempotencyKey,
    };
  }

  public static toResponse(
    terminal: DirectFreeTerminalRequest,
  ): AcquireDirectFreeCourseResponseDto {
    return {
      enrollmentTarget: terminal.enrollmentId,
      courseId: terminal.courseId,
      acquiredCourseRevisionId: terminal.acquiredCourseRevisionId,
      outcome: terminal.outcome,
    };
  }
}
