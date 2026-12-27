import {
  Body,
  Controller,
  Get,
  Header,
  HttpStatus,
  Inject,
  Param,
  Put,
  Query,
  Res,
  Req,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { ApiExtraModels, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Readable } from 'node:stream';

import { ProblemDetailsDto } from '#shared/http/problem-details';
import { PublicProblemException } from '#shared/http/public-problem.exception';
import { getRequestId } from '#shared/http/request-correlation';
import type { Optional } from '#shared/types/absence.types';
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
  LEARNING_PROTECTED_LESSON_DELIVERY_PORT,
  type LearningProtectedLessonDeliveryPort,
  type ProtectedLessonDeliveryDescriptor,
} from '../../../application/interfaces/learning-protected-lesson-delivery.port';
import type { LearningMediaAccessDenial } from '../../../application/contracts/learning-media-access.contracts';
import {
  MEDIA_PROTECTED_FILE_READER_PORT,
  type MediaProtectedFileByteInterval,
  type MediaProtectedFileDescriptor,
  type MediaProtectedFileOpenResult,
  type MediaProtectedFileReadCapability,
  type MediaProtectedFileReaderPort,
} from '../../../../media/application/interfaces/media-protected-file-reader.port';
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
  ProtectedLessonTextResponseDto,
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
  ApiGetProtectedLessonContent,
  ApiListMyLearning,
  ApiSetLessonProgress,
  ApiSetEnrollmentOrganization,
} from '../metadata/learning.openapi';

@ApiTags('learning')
@ApiExtraModels(ProblemDetailsDto, ProtectedLessonTextResponseDto)
@Controller('learning')
export class LearningController {
  public constructor(
    private readonly myLearning: MyLearningService,
    private readonly curriculum: LearningCurriculumService,
    private readonly progress: LessonProgressService,
    private readonly organization: LearningOrganizationService,
    @Inject(LEARNING_PROTECTED_LESSON_DELIVERY_PORT)
    private readonly protectedLessonDelivery: LearningProtectedLessonDeliveryPort,
    @Inject(MEDIA_PROTECTED_FILE_READER_PORT)
    private readonly protectedFileReader: MediaProtectedFileReaderPort,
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

  @Get('enrollments/:enrollmentTarget/lessons/:stableLessonId/content')
  @Header('Cache-Control', 'private, no-store')
  @UseGuards(LearningAuthenticatedReadGuard)
  @ApiGetProtectedLessonContent()
  public async getProtectedLessonContent(
    @CurrentAuthenticatedIdentity() actorId: string,
    @Param() params: StableLessonParamDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ProtectedLessonTextResponseDto | StreamableFile> {
    LearningTransportMapper.requireNoQuery(request);
    LearningTransportMapper.requireNoBody(request);
    const admission = await this.protectedLessonDelivery.admit(
      LearningTransportMapper.toLessonTarget(actorId, params),
    );
    if (admission.kind === 'DENIED') this.throwProtectedLessonDenial(admission.denial);
    if (admission.kind === 'CONTENT_NOT_AVAILABLE') {
      throw new PublicProblemException(HttpStatus.NOT_FOUND, 'LESSON_CONTENT_NOT_AVAILABLE');
    }
    if (admission.kind === 'UNAVAILABLE') this.throwDeliveryUnavailable();

    const { descriptor } = admission;
    if (descriptor.contentKind === 'TEXT' && descriptor.media.kind === 'READY_TEXT') {
      return new ProtectedLessonTextResponseDto({
        contentKind: 'TEXT',
        document: descriptor.media.document,
      });
    }
    if (descriptor.media.kind !== 'READY_FILE') {
      throw new PublicProblemException(HttpStatus.NOT_FOUND, 'LESSON_CONTENT_NOT_AVAILABLE');
    }

    const file = this.toProtectedFileDescriptor(descriptor);
    if (file === undefined) {
      throw new PublicProblemException(HttpStatus.NOT_FOUND, 'LESSON_CONTENT_NOT_AVAILABLE');
    }
    const capability = await this.inspectProtectedFile(file);
    if (capability.kind === 'OBJECT_ABSENT') {
      throw new PublicProblemException(HttpStatus.NOT_FOUND, 'LESSON_CONTENT_NOT_AVAILABLE');
    }
    const requestedRange = request.headers.range;
    if (capability.kind === 'UNAVAILABLE') {
      if (requestedRange !== undefined) this.throwRangeUnavailable();
      this.throwDeliveryUnavailable();
    }
    if (capability.byteLength !== file.byteLength) this.throwDeliveryUnavailable();
    if (requestedRange === undefined && !capability.wholeSupported) this.throwDeliveryUnavailable();
    if (requestedRange !== undefined && !capability.rangeSupported) this.throwRangeUnavailable();

    const interval =
      requestedRange === undefined
        ? undefined
        : parseSingleByteRange(requestedRange, file.byteLength);
    if (response.destroyed) return this.emptyDisconnectedStream();
    let opened: MediaProtectedFileOpenResult;
    try {
      opened = await this.openProtectedFile(file, interval);
    } catch (error: unknown) {
      if (response.destroyed) return this.emptyDisconnectedStream();
      throw error;
    }
    if (response.destroyed) {
      if (opened.kind === 'OPEN') this.disposeDisconnectedProtectedBody(opened.body);
      return this.emptyDisconnectedStream();
    }
    if (opened.kind === 'OBJECT_ABSENT') {
      throw new PublicProblemException(HttpStatus.NOT_FOUND, 'LESSON_CONTENT_NOT_AVAILABLE');
    }
    if (opened.kind === 'UNAVAILABLE') this.throwDeliveryUnavailable();
    const openedBody = opened.body;

    const onResponseClose = (): void => {
      openedBody.destroy();
    };
    const releaseResponseClose = (): void => {
      response.off('close', onResponseClose);
    };
    openedBody.once('end', releaseResponseClose);
    openedBody.once('close', releaseResponseClose);
    openedBody.once('error', releaseResponseClose);
    response.once('close', onResponseClose);

    const length = interval === undefined ? file.byteLength : interval.end - interval.start + 1;
    response.status(interval === undefined ? HttpStatus.OK : HttpStatus.PARTIAL_CONTENT);
    response.setHeader('Cache-Control', 'private, no-store');
    if (capability.rangeSupported) response.setHeader('Accept-Ranges', 'bytes');
    if (interval !== undefined) {
      response.setHeader(
        'Content-Range',
        `bytes ${interval.start}-${interval.end}/${file.byteLength}`,
      );
    }
    const stream = new StreamableFile(openedBody, {
      disposition: 'attachment',
      length,
      type: file.contentKind === 'PDF' ? 'application/pdf' : 'video/mp4',
    });
    stream.setErrorLogger(() => undefined);
    stream.setErrorHandler((_error, streamResponse) => {
      releaseResponseClose();
      if (streamResponse.destroyed) return;
      if (streamResponse.headersSent) {
        (streamResponse as Response).destroy();
        return;
      }
      const errorResponse = streamResponse as Response;
      errorResponse.removeHeader('Accept-Ranges');
      errorResponse.removeHeader('Content-Disposition');
      errorResponse.removeHeader('Content-Length');
      errorResponse.removeHeader('Content-Range');
      errorResponse
        .status(HttpStatus.SERVICE_UNAVAILABLE)
        .type('application/problem+json')
        .send(
          new ProblemDetailsDto(
            'about:blank',
            'Service Unavailable',
            HttpStatus.SERVICE_UNAVAILABLE,
            'The request could not be completed.',
            'LESSON_DELIVERY_UNAVAILABLE',
            getRequestId(errorResponse),
          ),
        );
    });
    return stream;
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

  private throwProtectedLessonDenial(denial: LearningMediaAccessDenial): never {
    switch (denial) {
      case 'TARGET_HIDDEN':
        throw new PublicProblemException(HttpStatus.NOT_FOUND, 'LEARNING_TARGET_NOT_FOUND');
      case 'MEMBERSHIP_DENIED':
        throw new PublicProblemException(HttpStatus.NOT_FOUND, 'LESSON_NOT_AVAILABLE');
      case 'RESTRICTION_DENIED':
        throw new PublicProblemException(HttpStatus.FORBIDDEN, 'LEARNING_ACCESS_DENIED');
      case 'BINDING_ABSENT':
      case 'BINDING_NOT_READY':
        throw new PublicProblemException(HttpStatus.NOT_FOUND, 'LESSON_CONTENT_NOT_AVAILABLE');
    }
  }

  private throwDeliveryUnavailable(): never {
    throw new PublicProblemException(HttpStatus.SERVICE_UNAVAILABLE, 'LESSON_DELIVERY_UNAVAILABLE');
  }

  private throwRangeUnavailable(): never {
    throw new PublicProblemException(HttpStatus.SERVICE_UNAVAILABLE, 'LESSON_RANGE_UNAVAILABLE');
  }

  private toProtectedFileDescriptor(
    descriptor: ProtectedLessonDeliveryDescriptor,
  ): Optional<MediaProtectedFileDescriptor> {
    if (descriptor.media.kind !== 'READY_FILE') return undefined;
    if (descriptor.contentKind !== 'VIDEO' && descriptor.contentKind !== 'PDF') return undefined;
    return { contentKind: descriptor.contentKind, ...descriptor.media };
  }

  private async inspectProtectedFile(
    file: MediaProtectedFileDescriptor,
  ): Promise<MediaProtectedFileReadCapability> {
    try {
      return await this.protectedFileReader.inspect(file);
    } catch {
      this.throwDeliveryUnavailable();
    }
  }

  private async openProtectedFile(
    file: MediaProtectedFileDescriptor,
    interval: Optional<MediaProtectedFileByteInterval>,
  ): Promise<MediaProtectedFileOpenResult> {
    try {
      return await this.protectedFileReader.open(file, interval);
    } catch {
      this.throwDeliveryUnavailable();
    }
  }

  private disposeDisconnectedProtectedBody(body: Readable): void {
    const discardError = (): void => undefined;
    const releaseDiscardError = (): void => {
      body.off('error', discardError);
    };
    body.once('error', discardError);
    body.once('close', releaseDiscardError);
    body.destroy();
  }

  private emptyDisconnectedStream(): StreamableFile {
    return new StreamableFile(Readable.from([]));
  }
}

function parseSingleByteRange(value: string, byteLength: number): MediaProtectedFileByteInterval {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (match === null || (match[1] === '' && match[2] === '')) throwRangeNotSatisfiable();
  const startText = match[1] ?? '';
  const endText = match[2] ?? '';
  if (startText === '') {
    const suffixLength = parseSafeInteger(endText);
    if (suffixLength === undefined || suffixLength === 0) throwRangeNotSatisfiable();
    return { start: Math.max(0, byteLength - suffixLength), end: byteLength - 1 };
  }
  const start = parseSafeInteger(startText);
  if (start === undefined || start >= byteLength) throwRangeNotSatisfiable();
  if (endText === '') return { start, end: byteLength - 1 };
  const requestedEnd = parseSafeInteger(endText);
  if (requestedEnd === undefined || requestedEnd < start) throwRangeNotSatisfiable();
  return { start, end: Math.min(requestedEnd, byteLength - 1) };
}

function parseSafeInteger(value: string): Optional<number> {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function throwRangeNotSatisfiable(): never {
  throw new PublicProblemException(
    HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE,
    'LESSON_RANGE_NOT_SATISFIABLE',
  );
}
