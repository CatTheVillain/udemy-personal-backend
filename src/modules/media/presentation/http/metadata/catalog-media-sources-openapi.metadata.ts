import { applyDecorators } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiConsumes,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiPayloadTooLargeResponse,
  ApiServiceUnavailableResponse,
  ApiUnauthorizedResponse,
  ApiUnsupportedMediaTypeResponse,
  getSchemaPath,
  type ApiResponseNoStatusOptions,
} from '@nestjs/swagger';

import {
  CatalogMediaSourcesApiResponseDto,
  CatalogReadyFileApiResponseDto,
} from '../dto/catalog-media-sources.response.dto';
import { MEDIA_UPLOAD_OPERATION_HEADER } from '../mappers/catalog-media-sources.http-mapper';
import { ProblemDetailsDto } from '#shared/http/problem-details';

const NO_STORE = { 'Cache-Control': { schema: { type: 'string', example: 'no-store' } } };

export function ApiListMediaSources(): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary: 'List Media sources for the instructor’s exact authorable draft' }),
    ApiOkResponse({ type: CatalogMediaSourcesApiResponseDto, headers: NO_STORE }),
    ApiBadRequestResponse(problem('The course or revision identifier is invalid.')),
    ApiConflictResponse(problem('The revision is no longer an authorable draft.')),
    authorScopeProblems(),
  );
}

export function ApiPutMediaSource(): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary: 'Verify and finalize the exact draft lesson’s declared file' }),
    ApiParam({ name: 'stableLessonId', schema: { type: 'string', format: 'uuid' } }),
    ApiHeader({ name: 'X-CSRF-Token', required: true }),
    ApiHeader({
      name: MEDIA_UPLOAD_OPERATION_HEADER,
      required: true,
      schema: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]+$' },
    }),
    ApiHeader({ name: 'Content-Length', required: true }),
    ApiConsumes('video/mp4', 'application/pdf'),
    ApiBody({ required: true, schema: { type: 'string', format: 'binary' } }),
    ApiOkResponse({ type: CatalogReadyFileApiResponseDto, headers: NO_STORE }),
    ApiBadRequestResponse(
      problem('The framing, declaration, file structure, or digest is invalid.'),
    ),
    ApiConflictResponse(
      problem(
        'The author lane is busy, or the draft or file state conflicts.',
        'Delay in seconds, included only for MEDIA_SOURCE_BUSY.',
      ),
    ),
    ApiPayloadTooLargeResponse(problem('The upload exceeds the byte limit for its declared type.')),
    ApiUnsupportedMediaTypeResponse(
      problem('The media type or transfer representation is unsupported.'),
    ),
    authorScopeProblems(),
  );
}

function authorScopeProblems(): MethodDecorator {
  return applyDecorators(
    ApiCookieAuth('preAuthSession'),
    ApiParam({ name: 'courseId', schema: { type: 'string', format: 'uuid' } }),
    ApiParam({ name: 'revisionId', schema: { type: 'string', format: 'uuid' } }),
    ApiUnauthorizedResponse(problem('An authenticated session is required.')),
    ApiForbiddenResponse(
      problem('The current identity lacks permission or has invalid CSRF proof.'),
    ),
    ApiNotFoundResponse(problem('The scoped resource could not be found.')),
    ApiServiceUnavailableResponse(
      problem(
        'The authoritative Media result is unavailable.',
        'Delay in seconds, included only for MEDIA_SOURCE_UNAVAILABLE.',
      ),
    ),
  );
}

function problem(description: string, retryAfterDescription?: string): ApiResponseNoStatusOptions {
  return {
    description,
    headers: {
      ...NO_STORE,
      ...(retryAfterDescription === undefined
        ? {}
        : {
            'Retry-After': {
              description: retryAfterDescription,
              required: false,
              schema: { type: 'string', example: '30' },
            },
          }),
    },
    content: { 'application/problem+json': { schema: { $ref: getSchemaPath(ProblemDetailsDto) } } },
  };
}
