import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { ApiExtraModels, ApiTags } from '@nestjs/swagger';

import { CatalogAuthoringService } from '../../../application/services/catalog-authoring.service';
import { CurrentAuthenticatedSession } from '../../../../identity/presentation/http/decorators/current-authenticated-session.decorator';
import { AuthenticatedSessionContext } from '../../../../identity/application/authentication/contracts/identity-authentication.contracts';
import { AuthenticatedCsrfGuard } from '../../../../identity/presentation/http/guards/authenticated-csrf.guard';
import { ProblemDetailsDto } from '#shared/http/problem-details';
import { CreateCourseDto, ReplaceInitialCandidateDto } from '../dto/catalog-authoring.request.dto';
import { AuthorCourseApiResponseDto, AuthorCourseDto } from '../dto/catalog-authoring.response.dto';
import { RevisionLifecycleDto } from '../dto/catalog-moderation.response.dto';
import {
  ApiCreateCourseDocumentation,
  ApiReplaceInitialCandidateDocumentation,
  ApiSubmitCourseRevisionDocumentation,
} from '../metadata/catalog-authoring-openapi.metadata';
import { CatalogAuthoringRequestMapper } from '../mappers/catalog-authoring.request-mapper';
import { CatalogAuthoringResponseMapper } from '../mappers/catalog-authoring.response-mapper';
import { throwCatalogAuthoringFailure } from '../mappers/catalog-authoring.error-mapper';
import {
  CatalogModerationValidationFilter,
  throwCatalogModerationFailure,
} from '../mappers/catalog-moderation.error-mapper';
import { CatalogModerationRequestMapper } from '../mappers/catalog-moderation.request-mapper';
import { CatalogModerationResponseMapper } from '../mappers/catalog-moderation.response-mapper';

@ApiTags('catalog')
@ApiExtraModels(AuthorCourseApiResponseDto, ProblemDetailsDto)
@Controller('courses')
export class CatalogAuthoringController {
  public constructor(private readonly authoring: CatalogAuthoringService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(AuthenticatedCsrfGuard)
  @ApiCreateCourseDocumentation()
  public async create(
    @Body() body: CreateCourseDto,
    @CurrentAuthenticatedSession() context: AuthenticatedSessionContext,
  ): Promise<AuthorCourseDto> {
    const result = await this.authoring.create(
      CatalogAuthoringRequestMapper.toCreateCommand(context.userId, body),
    );
    if (result.kind !== 'created') throwCatalogAuthoringFailure(result);
    return CatalogAuthoringResponseMapper.toDto(result.course);
  }

  @Post(':courseId/initial-candidates/:revisionId/replace')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(AuthenticatedCsrfGuard)
  @ApiReplaceInitialCandidateDocumentation()
  public async replace(
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Param('revisionId', ParseUUIDPipe) revisionId: string,
    @Body() body: ReplaceInitialCandidateDto,
    @CurrentAuthenticatedSession() context: AuthenticatedSessionContext,
  ): Promise<AuthorCourseDto> {
    const result = await this.authoring.replace(
      CatalogAuthoringRequestMapper.toReplaceCommand(context.userId, courseId, revisionId, body),
    );
    if (result.kind !== 'replaced') throwCatalogAuthoringFailure(result);
    return CatalogAuthoringResponseMapper.toDto(result.course);
  }

  @Post(':courseId/revisions/:revisionId/submit')
  @HttpCode(HttpStatus.OK)
  @UseFilters(CatalogModerationValidationFilter)
  @UseGuards(AuthenticatedCsrfGuard)
  @ApiSubmitCourseRevisionDocumentation()
  public async submit(
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Param('revisionId', ParseUUIDPipe) revisionId: string,
    @Body() body: unknown,
    @CurrentAuthenticatedSession() context: AuthenticatedSessionContext,
  ): Promise<RevisionLifecycleDto> {
    const result = await this.authoring.submit(
      CatalogModerationRequestMapper.toSubmitCommand(context.userId, courseId, revisionId, body),
    );
    if (result.kind !== 'submitted') throwCatalogModerationFailure(result);
    return CatalogModerationResponseMapper.toLifecycleDto(result.revision);
  }
}
