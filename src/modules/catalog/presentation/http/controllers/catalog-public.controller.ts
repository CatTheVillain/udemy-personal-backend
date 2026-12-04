import { Controller, Get, Param, ParseUUIDPipe, Req, UseFilters } from '@nestjs/common';
import type { Request } from 'express';
import { ApiExtraModels, ApiTags } from '@nestjs/swagger';

import { CatalogPublicReadService } from '../../../application/services/catalog-public-read.service';
import { ProblemDetailsDto } from '#shared/http/problem-details';
import {
  PublicCatalogDetailResponseDto,
  PublicCatalogItemDto,
  PublicCatalogListResponseDto,
} from '../dto/catalog-public.response.dto';
import {
  CatalogPublicValidationFilter,
  throwCatalogNotPublic,
} from '../mappers/catalog-public.error-mapper';
import { CatalogPublicRequestMapper } from '../mappers/catalog-public.request-mapper';
import { CatalogPublicResponseMapper } from '../mappers/catalog-public.response-mapper';
import {
  ApiGetPublicCatalogDocumentation,
  ApiListPublicCatalogDocumentation,
} from '../metadata/catalog-public-openapi.metadata';

@ApiTags('catalog')
@ApiExtraModels(
  PublicCatalogListResponseDto,
  PublicCatalogDetailResponseDto,
  PublicCatalogItemDto,
  ProblemDetailsDto,
)
@Controller('catalog')
@UseFilters(CatalogPublicValidationFilter)
export class CatalogPublicController {
  public constructor(private readonly catalog: CatalogPublicReadService) {}

  @Get()
  @ApiListPublicCatalogDocumentation()
  public async list(@Req() request: Request): Promise<PublicCatalogListResponseDto> {
    const querySeparator = request.originalUrl.indexOf('?');
    const query = querySeparator === -1 ? '' : request.originalUrl.slice(querySeparator + 1);
    const mapped = CatalogPublicRequestMapper.toListQuery(query);
    return CatalogPublicResponseMapper.toListResponse(await this.catalog.list(mapped), mapped);
  }

  @Get(':courseId')
  @ApiGetPublicCatalogDocumentation()
  public async detail(
    @Param('courseId', ParseUUIDPipe) courseId: string,
  ): Promise<PublicCatalogDetailResponseDto> {
    const item = await this.catalog.findByCourseId(courseId);
    if (item === null) throwCatalogNotPublic();
    return CatalogPublicResponseMapper.toDetailResponse(item);
  }
}
