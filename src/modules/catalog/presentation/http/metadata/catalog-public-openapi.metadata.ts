import { applyDecorators } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponseNoStatusOptions,
  getSchemaPath,
} from '@nestjs/swagger';

import { ProblemDetailsDto } from '#shared/http/problem-details';
import {
  PublicCatalogDetailResponseDto,
  PublicCatalogListResponseDto,
} from '../dto/catalog-public.response.dto';

export function ApiListPublicCatalogDocumentation(): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary: 'List publicly visible courses' }),
    ApiQuery({
      name: 'page',
      required: false,
      schema: { type: 'integer', minimum: 1, default: 1 },
    }),
    ApiQuery({
      name: 'limit',
      required: false,
      schema: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
    }),
    ApiQuery({ name: 'search', required: false, type: String, minLength: 1, maxLength: 200 }),
    ApiQuery({
      name: 'filter',
      required: false,
      style: 'deepObject',
      explode: true,
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          priceMin: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
          priceMax: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
          currency: { type: 'string', pattern: '^[A-Z]{3}$' },
        },
      },
    }),
    ApiQuery({ name: 'sort', required: false, enum: ['publishedAt:DESC'] }),
    ApiQuery({
      name: 'select',
      required: false,
      enum: ['courseId,title,summary,price,publishedAt,curriculum'],
    }),
    ApiOkResponse({ type: PublicCatalogListResponseDto }),
    ApiBadRequestResponse(problem('The Catalog query is invalid.')),
  );
}

export function ApiGetPublicCatalogDocumentation(): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary: 'Get a publicly visible course' }),
    ApiParam({ name: 'courseId', schema: { type: 'string', format: 'uuid' } }),
    ApiOkResponse({ type: PublicCatalogDetailResponseDto }),
    ApiBadRequestResponse(problem('The Catalog course identifier is invalid.')),
    ApiNotFoundResponse(problem('The requested course is not public.')),
  );
}

function problem(description: string): ApiResponseNoStatusOptions {
  return {
    description,
    content: { 'application/problem+json': { schema: { $ref: getSchemaPath(ProblemDetailsDto) } } },
  };
}
