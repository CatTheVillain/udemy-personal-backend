import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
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
import {
  ApiCreateCourseDocumentation,
  ApiReplaceInitialCandidateDocumentation,
} from '../metadata/catalog-authoring-openapi.metadata';
import { CatalogAuthoringRequestMapper } from '../mappers/catalog-authoring.request-mapper';
import { CatalogAuthoringResponseMapper } from '../mappers/catalog-authoring.response-mapper';
import { throwCatalogAuthoringFailure } from '../mappers/catalog-authoring.error-mapper';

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
}
