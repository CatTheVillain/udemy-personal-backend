import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Put,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiExtraModels, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';

import type { AuthenticatedSessionContext } from '../../../../identity/application/authentication/contracts/identity-authentication.contracts';
import { CurrentAuthenticatedIdentity } from '../../../../identity/presentation/http/decorators/current-authenticated-identity.decorator';
import { CurrentAuthenticatedSession } from '../../../../identity/presentation/http/decorators/current-authenticated-session.decorator';
import { AuthenticatedCsrfGuard } from '../../../../identity/presentation/http/guards/authenticated-csrf.guard';
import { AuthenticatedReadGuard } from '../../../../identity/presentation/http/guards/authenticated-read.guard';
import { MediaIngestService } from '../../../application/services/media-ingest.service';
import type {
  CatalogMediaSourceDto,
  CatalogReadyFileDto,
} from '../dto/catalog-media-sources.response.dto';
import { CatalogMediaSourcesHttpMapper } from '../mappers/catalog-media-sources.http-mapper';
import {
  ApiListMediaSources,
  ApiPutMediaSource,
} from '../metadata/catalog-media-sources-openapi.metadata';
import { ProblemDetailsDto } from '#shared/http/problem-details';

@ApiTags('catalog')
@ApiExtraModels(ProblemDetailsDto)
@Controller('courses/:courseId/revisions/:revisionId/media-sources')
export class CatalogMediaSourcesController {
  public constructor(private readonly media: MediaIngestService) {}

  @Get()
  @UseGuards(AuthenticatedReadGuard)
  @ApiListMediaSources()
  public async list(
    @CurrentAuthenticatedIdentity() actorId: string,
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Param('revisionId', ParseUUIDPipe) revisionId: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<readonly CatalogMediaSourceDto[]> {
    const result = await this.media.list({ actorId, courseId, revisionId });
    return CatalogMediaSourcesHttpMapper.unwrap(result, response).map(
      CatalogMediaSourcesHttpMapper.toSourceDto,
    );
  }

  @Put(':stableLessonId/content')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthenticatedCsrfGuard)
  @ApiPutMediaSource()
  public async put(
    @CurrentAuthenticatedSession() session: AuthenticatedSessionContext,
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Param('revisionId', ParseUUIDPipe) revisionId: string,
    @Param('stableLessonId', ParseUUIDPipe) stableLessonId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<CatalogReadyFileDto> {
    const command = CatalogMediaSourcesHttpMapper.toAdmission(request, {
      actorId: session.userId,
      courseId,
      revisionId,
      stableLessonId,
    });
    const disconnected = new AbortController();
    const onClose = (): void => disconnected.abort();
    response.once('close', onClose);
    request.once('error', onClose);
    if (request.destroyed || response.destroyed) disconnected.abort();
    try {
      const result = await this.media.upload(command, request, disconnected.signal);
      return CatalogMediaSourcesHttpMapper.toReadyDto(
        CatalogMediaSourcesHttpMapper.unwrap(result, response),
      );
    } finally {
      request.off('error', onClose);
      response.off('close', onClose);
    }
  }
}
