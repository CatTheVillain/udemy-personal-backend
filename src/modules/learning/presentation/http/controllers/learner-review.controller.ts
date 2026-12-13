import {
  Body,
  Controller,
  Get,
  Header,
  Inject,
  Param,
  Put,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';

import type { AuthenticatedSessionContext } from '../../../../identity/application/authentication/contracts/identity-authentication.contracts';
import { CurrentAuthenticatedIdentity } from '../../../../identity/presentation/http/decorators/current-authenticated-identity.decorator';
import { CurrentAuthenticatedSession } from '../../../../identity/presentation/http/decorators/current-authenticated-session.decorator';
import {
  LEARNER_REVIEW_TRANSACTION_PORT,
  type LearnerReviewTransactionPort,
} from '../../../application/interfaces/learner-review-transaction.port';
import {
  GetOwnLearnerReviewParamsDto,
  UpsertLearnerReviewParamsDto,
  UpsertLearnerReviewRequestDto,
} from '../dto/learner-review.request.dto';
import type { LearnerReviewResponseDto } from '../dto/learner-review.response.dto';
import {
  LearningAuthenticatedCsrfGuard,
  LearningAuthenticatedReadGuard,
} from '../guards/learning-authentication.guard';
import { LearnerReviewBodyFieldsInterceptor } from '../interceptors/learner-review-body-fields.interceptor';
import { LearnerReviewErrorMapper } from '../mappers/learner-review-error.mapper';
import { LearnerReviewResponseMapper } from '../mappers/learner-review-response.mapper';
import { LearnerReviewTransportMapper } from '../mappers/learner-review-transport.mapper';
import { LearningTransportMapper } from '../mappers/learning-transport.mapper';
import { ApiGetOwnLearnerReview, ApiUpsertLearnerReview } from '../metadata/learner-review.openapi';

/** Private editor for the authenticated learner's own review of a course. */
@ApiTags('learning')
@Controller('learning/courses/:courseId/review')
export class LearnerReviewController {
  public constructor(
    @Inject(LEARNER_REVIEW_TRANSACTION_PORT) private readonly review: LearnerReviewTransactionPort,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @UseGuards(LearningAuthenticatedReadGuard)
  @ApiGetOwnLearnerReview()
  public async getOwn(
    @CurrentAuthenticatedIdentity() actorId: string,
    @Param() params: GetOwnLearnerReviewParamsDto,
    @Req() request: Request,
  ): Promise<LearnerReviewResponseDto> {
    LearningTransportMapper.requireNoQuery(request);
    LearningTransportMapper.requireNoBody(request);
    const result = await this.review.getOwn(LearnerReviewTransportMapper.toGet(actorId, params));
    if (result.kind !== 'FOUND') LearnerReviewErrorMapper.throwFailure(result);
    return LearnerReviewResponseMapper.toResponse(result.review);
  }

  @Put()
  @Header('Cache-Control', 'no-store')
  @UseGuards(LearningAuthenticatedCsrfGuard)
  @UseInterceptors(LearnerReviewBodyFieldsInterceptor)
  @ApiUpsertLearnerReview()
  public async upsert(
    @CurrentAuthenticatedSession() session: AuthenticatedSessionContext,
    @Param() params: UpsertLearnerReviewParamsDto,
    @Body() body: UpsertLearnerReviewRequestDto,
    @Req() request: Request,
  ): Promise<LearnerReviewResponseDto> {
    LearningTransportMapper.requireNoQuery(request);
    const input = LearnerReviewTransportMapper.toUpsert(session.userId, params, body);
    const result = await this.review.upsert(input);
    if (result.kind === 'DENIED') LearnerReviewErrorMapper.throwFailure(result);
    return LearnerReviewResponseMapper.toResponse(result.review);
  }
}
