import { applyDecorators } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiExtraModels,
  ApiForbiddenResponse,
  ApiHeader,
  ApiInternalServerErrorResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiUnauthorizedResponse,
  getSchemaPath,
  type ApiResponseNoStatusOptions,
} from '@nestjs/swagger';
import { ProblemDetailsDto } from '#shared/http/problem-details';
import { AcquireDirectFreeCourseRequestDto } from '../dto/direct-free-acquisition.request.dto';
import { AcquireDirectFreeCourseApiResponseDto } from '../dto/direct-free-acquisition.response.dto';

const NO_STORE = { 'Cache-Control': { schema: { type: 'string', example: 'no-store' } } };

export function ApiAcquireDirectFreeCourse(): MethodDecorator {
  const success = {
    type: AcquireDirectFreeCourseApiResponseDto,
    headers: NO_STORE,
  };
  return applyDecorators(
    ApiOperation({ summary: 'Acquire an eligible free course as the authenticated learner' }),
    ApiCookieAuth('preAuthSession'),
    ApiHeader({ name: 'Origin', required: true }),
    ApiHeader({ name: 'x-csrf-token', required: true }),
    ApiHeader({
      name: 'Idempotency-Key',
      required: true,
      schema: { type: 'string', format: 'uuid' },
      description: 'Send one canonical hyphenated UUID field line.',
    }),
    ApiExtraModels(ProblemDetailsDto, AcquireDirectFreeCourseRequestDto),
    ApiBody({
      required: true,
      schema: {
        type: 'object',
        allOf: [{ $ref: getSchemaPath(AcquireDirectFreeCourseRequestDto) }],
        maxProperties: 1,
      },
    }),
    ApiCreatedResponse({ ...success, description: 'A free Enrollment was created.' }),
    ApiOkResponse({ ...success, description: 'An existing Enrollment was used or replayed.' }),
    ApiBadRequestResponse(
      problem(
        'Invalid requests that reach this route return REQUEST_INVALID with the no-store Cache-Control directive. ' +
          'Malformed JSON syntax follows the application JSON parser’s problem response path.',
      ),
    ),
    ApiUnauthorizedResponse(
      problem('An active session is required. Code AUTHENTICATION_REQUIRED.'),
    ),
    ApiForbiddenResponse(problem('Origin or token validation failed. Code CSRF_INVALID.')),
    ApiNotFoundResponse(problem('The offer was not found. Code RESOURCE_NOT_FOUND.')),
    ApiConflictResponse(
      problem(
        'The key conflicts or its recorded Enrollment was revoked. Codes direct_free_idempotency_conflict and direct_free_acquisition_revoked.',
      ),
    ),
    ApiServiceUnavailableResponse(
      problem(
        'Admission or acquisition is temporarily unavailable. Codes HTTP_ERROR and direct_free_temporarily_unavailable.',
      ),
    ),
    ApiInternalServerErrorResponse(problem('An unexpected error occurred. Code INTERNAL_ERROR.')),
  );
}

function problem(description: string): ApiResponseNoStatusOptions {
  return {
    description,
    headers: NO_STORE,
    content: { 'application/problem+json': { schema: { $ref: getSchemaPath(ProblemDetailsDto) } } },
  };
}
