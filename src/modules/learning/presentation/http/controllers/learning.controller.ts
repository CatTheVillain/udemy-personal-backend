import {
  Body,
  Controller,
  Get,
  Header,
  HttpStatus,
  Param,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiExtraModels, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';

import { ProblemDetailsDto } from '#shared/http/problem-details';
import { PublicProblemException } from '#shared/http/public-problem.exception';
import { CurrentAuthenticatedIdentity } from '../../../../identity/presentation/http/decorators/current-authenticated-identity.decorator';
import { CurrentAuthenticatedSession } from '../../../../identity/presentation/http/decorators/current-authenticated-session.decorator';
import type { AuthenticatedSessionContext } from '../../../../identity/application/authentication/contracts/identity-authentication.contracts';
import { LearningCurriculumService } from '../../../application/services/learning-curriculum.service';
import { LessonProgressService } from '../../../application/services/lesson-progress.service';
import {
  MyLearningOrganizationUnavailableError,
  MyLearningService,
} from '../../../application/services/my-learning.service';
import { LearningOrganizationService } from '../../../application/services/learning-organization.service';
import {
  EnrollmentTargetParamDto,
  MyLearningQueryDto,
  SetLessonProgressRequestDto,
  SetEnrollmentOrganizationRequestDto,
  StableLessonParamDto,
} from '../dto/learning.request.dto';
import {
  LearningCurriculumResponseDto,
  EnrollmentOrganizationResponseDto,
  LessonProgressResponseDto,
  MyLearningResponseDto,
} from '../dto/learning.response.dto';
import {
  LearningAuthenticatedCsrfGuard,
  LearningAuthenticatedReadGuard,
} from '../guards/learning-authentication.guard';
import { LearningErrorMapper } from '../mappers/learning-error.mapper';
import { LearningResponseMapper } from '../mappers/learning-response.mapper';
import { LearningTransportMapper } from '../mappers/learning-transport.mapper';
import {
  ApiGetLearningCurriculum,
  ApiGetLessonProgress,
  ApiListMyLearning,
  ApiSetLessonProgress,
  ApiSetEnrollmentOrganization,
} from '../metadata/learning.openapi';

@ApiTags('learning')
@ApiExtraModels(ProblemDetailsDto)
@Controller('learning')
export class LearningController {
  public constructor(
    private readonly myLearning: MyLearningService,
    private readonly curriculum: LearningCurriculumService,
    private readonly progress: LessonProgressService,
    private readonly organization: LearningOrganizationService,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @UseGuards(LearningAuthenticatedReadGuard)
  @ApiListMyLearning()
  public async list(
    @CurrentAuthenticatedIdentity() actorId: string,
    @Query() query: MyLearningQueryDto,
    @Req() request: Request,
  ): Promise<MyLearningResponseDto> {
    LearningTransportMapper.requireNoBody(request);
    const input = LearningTransportMapper.toList(actorId, query);
    try {
      return LearningResponseMapper.toList(await this.myLearning.list(input), input);
    } catch (error: unknown) {
      if (error instanceof MyLearningOrganizationUnavailableError) {
        throw new PublicProblemException(
          HttpStatus.SERVICE_UNAVAILABLE,
          'LEARNING_ORGANIZATION_UNAVAILABLE',
        );
      }
      throw error;
    }
  }

  @Put('enrollments/:enrollmentTarget/organization')
  @Header('Cache-Control', 'no-store')
  @UseGuards(LearningAuthenticatedCsrfGuard)
  @ApiSetEnrollmentOrganization()
  public async setOrganization(
    @CurrentAuthenticatedSession() session: AuthenticatedSessionContext,
    @Param() params: EnrollmentTargetParamDto,
    @Body() body: SetEnrollmentOrganizationRequestDto,
    @Req() request: Request,
  ): Promise<EnrollmentOrganizationResponseDto> {
    LearningTransportMapper.requireNoQuery(request);
    const result = await this.organization.execute(
      LearningTransportMapper.toSetOrganization(session.userId, params, body),
    );
    if (result.kind === 'NOT_FOUND') {
      throw new PublicProblemException(HttpStatus.NOT_FOUND, 'LEARNING_TARGET_NOT_FOUND');
    }
    if (result.kind === 'CONFLICT') {
      throw new PublicProblemException(HttpStatus.CONFLICT, 'LEARNING_ORGANIZATION_CONFLICT');
    }
    if (result.kind === 'UNAVAILABLE') {
      throw new PublicProblemException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'LEARNING_ORGANIZATION_UNAVAILABLE',
      );
    }
    return LearningResponseMapper.toOrganization(result.organization);
  }

  @Get('enrollments/:enrollmentTarget/curriculum')
  @Header('Cache-Control', 'no-store')
  @UseGuards(LearningAuthenticatedReadGuard)
  @ApiGetLearningCurriculum()
  public async getCurriculum(
    @CurrentAuthenticatedIdentity() actorId: string,
    @Param() params: EnrollmentTargetParamDto,
    @Req() request: Request,
  ): Promise<LearningCurriculumResponseDto> {
    LearningTransportMapper.requireNoQuery(request);
    LearningTransportMapper.requireNoBody(request);
    const result = await this.curriculum.get(LearningTransportMapper.toTarget(actorId, params));
    if (result.kind === 'DENIED') LearningErrorMapper.throwDenial(result);
    return LearningResponseMapper.toCurriculum(result.curriculum);
  }

  @Get('enrollments/:enrollmentTarget/lessons/:stableLessonId/progress')
  @Header('Cache-Control', 'no-store')
  @UseGuards(LearningAuthenticatedReadGuard)
  @ApiGetLessonProgress()
  public async getProgress(
    @CurrentAuthenticatedIdentity() actorId: string,
    @Param() params: StableLessonParamDto,
    @Req() request: Request,
  ): Promise<LessonProgressResponseDto> {
    LearningTransportMapper.requireNoQuery(request);
    LearningTransportMapper.requireNoBody(request);
    const result = await this.progress.get(LearningTransportMapper.toLessonTarget(actorId, params));
    if (result.kind === 'DENIED') LearningErrorMapper.throwDenial(result);
    return LearningResponseMapper.toProgress(result.progress);
  }

  @Put('enrollments/:enrollmentTarget/lessons/:stableLessonId/progress')
  @Header('Cache-Control', 'no-store')
  @UseGuards(LearningAuthenticatedCsrfGuard)
  @ApiSetLessonProgress()
  public async setProgress(
    @CurrentAuthenticatedSession() session: AuthenticatedSessionContext,
    @Param() params: StableLessonParamDto,
    @Body() body: SetLessonProgressRequestDto,
    @Req() request: Request,
  ): Promise<LessonProgressResponseDto> {
    LearningTransportMapper.requireNoQuery(request);
    const result = await this.progress.set(
      LearningTransportMapper.toSetProgress(session.userId, params, body),
    );
    if (result.kind === 'DENIED') LearningErrorMapper.throwDenial(result);
    return LearningResponseMapper.toProgress(result.progress);
  }
}
