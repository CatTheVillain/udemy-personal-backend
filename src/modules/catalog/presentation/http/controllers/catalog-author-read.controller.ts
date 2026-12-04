import {
  BadRequestException,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Req,
  UseFilters,
  UseGuards,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Request } from 'express';
import { ApiExtraModels, ApiTags } from '@nestjs/swagger';

import { CatalogAuthorReadService } from '../../../application/services/catalog-author-read.service';
import { IdentityAccessFactsUnavailableFailure } from '../../../../identity/application/authentication/contracts/identity-authentication.contracts';
import { CurrentAuthenticatedIdentity } from '../../../../identity/presentation/http/decorators/current-authenticated-identity.decorator';
import { AuthenticatedReadGuard } from '../../../../identity/presentation/http/guards/authenticated-read.guard';
import { ProblemDetailsDto } from '#shared/http/problem-details';
import {
  AuthorCourseDetailResponseDto,
  AuthorCourseListResponseDto,
} from '../dto/catalog-author-read.response.dto';
import {
  CatalogAuthorReadValidationFilter,
  throwCatalogAuthorReadFailure,
} from '../mappers/catalog-author-read.error-mapper';
import { CatalogAuthorReadRequestMapper } from '../mappers/catalog-author-read.request-mapper';
import { CatalogAuthorReadResponseMapper } from '../mappers/catalog-author-read.response-mapper';
import {
  ApiGetAuthorCourseDocumentation,
  ApiListAuthorCoursesDocumentation,
} from '../metadata/catalog-author-read-openapi.metadata';

@ApiTags('catalog')
@ApiExtraModels(AuthorCourseListResponseDto, AuthorCourseDetailResponseDto, ProblemDetailsDto)
@Controller('courses')
@UseGuards(AuthenticatedReadGuard)
@UseFilters(CatalogAuthorReadValidationFilter)
export class CatalogAuthorReadController {
  public constructor(private readonly catalog: CatalogAuthorReadService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiListAuthorCoursesDocumentation()
  public async list(
    @Req() request: Request,
    @CurrentAuthenticatedIdentity() actorId: string,
  ): Promise<AuthorCourseListResponseDto> {
    assertNoBody(request);
    const querySeparator = request.originalUrl.indexOf('?');
    const rawQuery = querySeparator === -1 ? '' : request.originalUrl.slice(querySeparator + 1);
    const query = CatalogAuthorReadRequestMapper.toListQuery(rawQuery);
    let outcome;
    try {
      outcome = await this.catalog.list({ actorId, query });
    } catch (error: unknown) {
      if (error instanceof IdentityAccessFactsUnavailableFailure) {
        throw new ServiceUnavailableException();
      }
      throw error;
    }
    if (outcome.kind !== 'list') throwCatalogAuthorReadFailure(outcome);
    return CatalogAuthorReadResponseMapper.toListResponse(outcome.page, query);
  }

  @Get(':courseId')
  @Header('Cache-Control', 'no-store')
  @ApiGetAuthorCourseDocumentation()
  public async detail(
    @Param('courseId', ParseUUIDPipe) courseId: string,
    @Req() request: Request,
    @CurrentAuthenticatedIdentity() actorId: string,
  ): Promise<AuthorCourseDetailResponseDto> {
    assertNoBody(request);
    if (request.originalUrl.includes('?')) throw new BadRequestException();
    let outcome;
    try {
      outcome = await this.catalog.findByCourseId({ actorId, courseId });
    } catch (error: unknown) {
      if (error instanceof IdentityAccessFactsUnavailableFailure) {
        throw new ServiceUnavailableException();
      }
      throw error;
    }
    if (outcome.kind !== 'found') throwCatalogAuthorReadFailure(outcome);
    return CatalogAuthorReadResponseMapper.toDetailResponse(outcome.course);
  }
}

function assertNoBody(request: Request): void {
  const contentLength = request.headers['content-length'];
  if (
    request.headers['transfer-encoding'] !== undefined ||
    (contentLength !== undefined && contentLength !== '0')
  ) {
    throw new BadRequestException();
  }
}
