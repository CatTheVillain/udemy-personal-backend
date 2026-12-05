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
import { AuthenticatedSessionContext } from '../../../../identity/application/authentication/contracts/identity-authentication.contracts';
import { CurrentAuthenticatedSession } from '../../../../identity/presentation/http/decorators/current-authenticated-session.decorator';
import { AuthenticatedCsrfGuard } from '../../../../identity/presentation/http/guards/authenticated-csrf.guard';
import { ProblemDetailsDto } from '#shared/http/problem-details';
import {
  PublishCourseRevisionDto,
  ChangePublicVisibilityDto,
  ReviewCourseRevisionDto,
  RollbackMinorCorrectionDto,
} from '../dto/catalog-moderation.request.dto';
import {
  PublicationApiResponseDto,
  PublicationDto,
  RevisionLifecycleApiResponseDto,
  RevisionLifecycleDto,
  PublicVisibilityApiResponseDto,
  PublicVisibilityDto,
  RollbackDto,
} from '../dto/catalog-moderation.response.dto';
import {
  CatalogModerationValidationFilter,
  throwCatalogModerationFailure,
} from '../mappers/catalog-moderation.error-mapper';
import { CatalogModerationRequestMapper } from '../mappers/catalog-moderation.request-mapper';
import { CatalogModerationResponseMapper } from '../mappers/catalog-moderation.response-mapper';
import {
  ApiPublishCourseRevisionDocumentation,
  ApiReviewCourseRevisionDocumentation,
  ApiChangePublicVisibilityDocumentation,
  ApiRollbackMinorCorrectionDocumentation,
} from '../metadata/catalog-moderation-openapi.metadata';

@ApiTags('catalog-moderation')
@ApiExtraModels(
  PublicationApiResponseDto,
  PublicationDto,
  ProblemDetailsDto,
  RevisionLifecycleApiResponseDto,
  RevisionLifecycleDto,
  PublicVisibilityApiResponseDto,
  PublicVisibilityDto,
)
@Controller('moderation/courses')
export class CatalogModerationController {
  public constructor(private readonly authoring: CatalogAuthoringService) {}

  @Post(':courseId/revisions/:revisionId/review')
  @HttpCode(HttpStatus.OK)
  @UseFilters(CatalogModerationValidationFilter)
  @UseGuards(AuthenticatedCsrfGuard)
  @ApiReviewCourseRevisionDocumentation()
  public async review(
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Param('revisionId', ParseUUIDPipe) revisionId: string,
    @Body() body: ReviewCourseRevisionDto,
    @CurrentAuthenticatedSession() context: AuthenticatedSessionContext,
  ): Promise<RevisionLifecycleDto> {
    const result = await this.authoring.review(
      CatalogModerationRequestMapper.toReviewCommand(context.userId, courseId, revisionId, body),
    );
    if (result.kind !== 'reviewed') throwCatalogModerationFailure(result);
    return CatalogModerationResponseMapper.toLifecycleDto(result.revision);
  }

  @Post(':courseId/revisions/:revisionId/publish')
  @HttpCode(HttpStatus.OK)
  @UseFilters(CatalogModerationValidationFilter)
  @UseGuards(AuthenticatedCsrfGuard)
  @ApiPublishCourseRevisionDocumentation()
  public async publish(
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Param('revisionId', ParseUUIDPipe) revisionId: string,
    @Body() body: PublishCourseRevisionDto,
    @CurrentAuthenticatedSession() context: AuthenticatedSessionContext,
  ): Promise<PublicationDto> {
    const result = await this.authoring.publish(
      CatalogModerationRequestMapper.toPublishCommand(context.userId, courseId, revisionId, body),
    );
    if (result.kind !== 'published') throwCatalogModerationFailure(result);
    return CatalogModerationResponseMapper.toPublicationDto(result.publication);
  }

  @Post(':courseId/public-visibility')
  @HttpCode(HttpStatus.OK)
  @UseFilters(CatalogModerationValidationFilter)
  @UseGuards(AuthenticatedCsrfGuard)
  @ApiChangePublicVisibilityDocumentation()
  public async changePublicVisibility(
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Body() body: ChangePublicVisibilityDto,
    @CurrentAuthenticatedSession() context: AuthenticatedSessionContext,
  ): Promise<PublicVisibilityDto> {
    const result = await this.authoring.changePublicVisibility(
      CatalogModerationRequestMapper.toChangeVisibilityCommand(context.userId, courseId, body),
    );
    if (result.kind !== 'visibility_changed') throwCatalogModerationFailure(result);
    return CatalogModerationResponseMapper.toPublicVisibilityDto(result.visibility);
  }

  @Post(':courseId/minor-corrections/:revisionId/rollback')
  @HttpCode(HttpStatus.OK)
  @UseFilters(CatalogModerationValidationFilter)
  @UseGuards(AuthenticatedCsrfGuard)
  @ApiRollbackMinorCorrectionDocumentation()
  public async rollbackMinor(
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Param('revisionId', ParseUUIDPipe) revisionId: string,
    @Body() body: RollbackMinorCorrectionDto,
    @CurrentAuthenticatedSession() context: AuthenticatedSessionContext,
  ): Promise<RollbackDto> {
    const result = await this.authoring.rollbackMinor(
      CatalogModerationRequestMapper.toRollbackCommand(context.userId, courseId, revisionId, body),
    );
    if (result.kind !== 'rolled_back') throwCatalogModerationFailure(result);
    return CatalogModerationResponseMapper.toRollbackDto(result.publication);
  }
}
