import { applyDecorators } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiInternalServerErrorResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiPayloadTooLargeResponse,
  ApiQuery,
  ApiConflictResponse,
  ApiHeader,
  ApiPartialContentResponse,
  ApiRequestedRangeNotSatisfiableResponse,
  ApiServiceUnavailableResponse,
  ApiUnauthorizedResponse,
  getSchemaPath,
  type ApiResponseNoStatusOptions,
  type HeadersObject,
} from '@nestjs/swagger';

import { ProblemDetailsDto } from '#shared/http/problem-details';
import {
  SetEnrollmentOrganizationRequestDto,
  SetLessonProgressRequestDto,
} from '../dto/learning.request.dto';
import {
  LearningCurriculumResponseDto,
  EnrollmentOrganizationResponseDto,
  LessonProgressResponseDto,
  MyLearningResponseDto,
  ProtectedLessonTextResponseDto,
} from '../dto/learning.response.dto';

export function ApiListMyLearning(): MethodDecorator {
  return applyDecorators(
    ApiOperation({
      summary: 'List the authenticated learner’s enrollment history',
      description:
        'Responses, including request-validation failures, use `Cache-Control: no-store`.',
    }),
    commonProblems(),
    ApiPayloadTooLargeResponse(problem('The request body exceeds the supported size.')),
    ApiQuery({
      name: 'page',
      required: false,
      schema: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER, default: 1 },
    }),
    ApiQuery({
      name: 'organizationState',
      required: false,
      schema: { type: 'string', enum: ['ACTIVE', 'ARCHIVED'] },
    }),
    ApiQuery({
      name: 'limit',
      required: false,
      schema: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
    }),
    ApiServiceUnavailableResponse(
      problem('The filtered organization read is temporarily unavailable.'),
    ),
    ApiOkResponse({ type: MyLearningResponseDto, headers: noStoreHeaders() }),
  );
}

export function ApiSetEnrollmentOrganization(): MethodDecorator {
  return applyDecorators(
    ApiOperation({
      summary: 'Archive or restore an authenticated learner enrollment',
      description:
        'Responses, including request-validation and CSRF failures, use `Cache-Control: no-store`.',
    }),
    commonProblems(),
    ApiPayloadTooLargeResponse(problem('The request body exceeds the supported size.')),
    ApiParam({ name: 'enrollmentTarget', schema: { type: 'string', format: 'uuid' } }),
    ApiHeader({ name: 'x-csrf-token', required: true }),
    ApiBody({ type: SetEnrollmentOrganizationRequestDto }),
    ApiForbiddenResponse(problem('Access is denied.')),
    ApiNotFoundResponse(problem('The enrollment was not found.')),
    ApiConflictResponse(problem('The organization version is stale.')),
    ApiServiceUnavailableResponse(problem('The organization operation is unavailable.')),
    ApiOkResponse({ type: EnrollmentOrganizationResponseDto, headers: noStoreHeaders() }),
  );
}

export function ApiGetLearningCurriculum(): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary: 'Read the authorized curriculum for an enrollment' }),
    commonProblems(),
    enrollmentProblems(),
    ApiOkResponse({ type: LearningCurriculumResponseDto }),
  );
}

export function ApiGetLessonProgress(): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary: 'Read progress for an authorized lesson' }),
    commonProblems(),
    enrollmentProblems(),
    stableLessonParam(),
    ApiOkResponse({ type: LessonProgressResponseDto }),
  );
}

export function ApiSetLessonProgress(): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary: 'Complete or undo completion of an authorized lesson' }),
    commonProblems(),
    enrollmentProblems(),
    stableLessonParam(),
    ApiHeader({ name: 'x-csrf-token', required: true }),
    ApiBody({ type: SetLessonProgressRequestDto }),
    ApiOkResponse({ type: LessonProgressResponseDto }),
  );
}

export function ApiGetProtectedLessonContent(): MethodDecorator {
  return applyDecorators(
    ApiOperation({
      summary: 'Read exact protected lesson content for the authenticated learner',
      description:
        'Each request authorizes an exact immutable lesson revision before any file body is opened. Text returns a JSON envelope. Files stream as attachments when serving capability is proven. All responses use `Cache-Control: private, no-store`.',
    }),
    commonProblems(),
    ApiParam({ name: 'enrollmentTarget', schema: { type: 'string', format: 'uuid' } }),
    stableLessonParam(),
    ApiHeader({
      name: 'Range',
      required: false,
      description: 'A single inclusive byte range for a file with range support.',
    }),
    ApiForbiddenResponse(problem('The lesson is restricted.')),
    ApiNotFoundResponse(problem('The enrollment, lesson, or lesson content is not available.')),
    ApiServiceUnavailableResponse(
      problem('Protected file delivery or the requested range is unavailable.'),
    ),
    ApiRequestedRangeNotSatisfiableResponse(
      problem('The authenticated, admitted file does not satisfy the requested range.'),
    ),
    ApiPartialContentResponse({
      description: 'A requested interval of an admitted file.',
      content: {
        'application/pdf': { schema: { type: 'string', format: 'binary' } },
        'video/mp4': { schema: { type: 'string', format: 'binary' } },
      },
      headers: protectedFileHeaders(true),
    }),
    ApiOkResponse({
      description: 'Admitted text JSON or a complete file attachment.',
      content: {
        'application/json': { schema: { $ref: getSchemaPath(ProtectedLessonTextResponseDto) } },
        'application/pdf': { schema: { type: 'string', format: 'binary' } },
        'video/mp4': { schema: { type: 'string', format: 'binary' } },
      },
      headers: protectedFileHeaders(false),
    }),
  );
}

function commonProblems(): MethodDecorator {
  return applyDecorators(
    ApiCookieAuth('preAuthSession'),
    ApiBadRequestResponse(problem('The request is invalid.')),
    ApiUnauthorizedResponse(problem('An authenticated session is required.')),
    ApiInternalServerErrorResponse(problem('An unexpected error occurred.')),
  );
}

function enrollmentProblems(): MethodDecorator {
  return applyDecorators(
    ApiParam({ name: 'enrollmentTarget', schema: { type: 'string', format: 'uuid' } }),
    ApiForbiddenResponse(problem('Access is denied.')),
    ApiNotFoundResponse(problem('The enrollment or lesson was not found.')),
  );
}

function stableLessonParam(): MethodDecorator {
  return ApiParam({ name: 'stableLessonId', schema: { type: 'string', format: 'uuid' } });
}

function problem(description: string): ApiResponseNoStatusOptions {
  return {
    description,
    content: { 'application/problem+json': { schema: { $ref: getSchemaPath(ProblemDetailsDto) } } },
  };
}

function noStoreHeaders(): Record<string, { schema: { type: 'string'; example: string } }> {
  return { 'Cache-Control': { schema: { type: 'string', example: 'no-store' } } };
}

function protectedFileHeaders(partial: boolean): HeadersObject {
  return {
    'Cache-Control': { schema: { type: 'string', example: 'private, no-store' } },
    'Content-Disposition': {
      description: 'Present on file responses.',
      required: partial,
      schema: { type: 'string', example: 'attachment' },
    },
    'Accept-Ranges': {
      description: 'Present on file responses when byte range support is proven.',
      required: partial,
      schema: { type: 'string', example: 'bytes' },
    },
    'Content-Length': {
      description: partial
        ? 'Exact number of bytes in the selected interval.'
        : 'Response body length in bytes, equal to the full file length for an attachment.',
      required: partial,
      schema: { type: 'integer', minimum: 0, example: 1 },
    },
    ...(partial
      ? {
          'Content-Range': {
            description:
              'Selected start and inclusive end positions, followed by the full file length.',
            required: true,
            schema: { type: 'string', example: 'bytes 0-0/1' },
          },
        }
      : {}),
  };
}
