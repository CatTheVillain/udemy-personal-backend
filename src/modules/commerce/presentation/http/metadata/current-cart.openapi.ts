import { applyDecorators } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiInternalServerErrorResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiUnauthorizedResponse,
  getSchemaPath,
  type ApiResponseNoStatusOptions,
} from '@nestjs/swagger';

import { ProblemDetailsDto } from '#shared/http/problem-details';
import { AddCartItemDto } from '../dto/current-cart.request.dto';
import { CartApiResponseDto } from '../dto/current-cart.response.dto';
import { ReserveCartApiResponseDto } from '../dto/reserve-cart.response.dto';
import { RESERVE_IDEMPOTENCY_KEY_MAX_LENGTH } from '../mappers/reserve-cart.request-mapper';

export function ApiGetCurrentCart(): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary: 'Read the authenticated actor’s current Cart' }),
    commonProblems(),
    ApiOkResponse({ type: CartApiResponseDto }),
    ApiNotFoundResponse(problem('The current Cart was not found.')),
  );
}

export function ApiAddCartItem(): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary: 'Add a course to the authenticated actor’s current Cart' }),
    commonProblems(),
    mutationRequirements(),
    ApiBody({ type: AddCartItemDto }),
    ApiCreatedResponse({ type: CartApiResponseDto }),
    ApiConflictResponse(problem('The course is already in the current Cart.')),
  );
}

export function ApiRemoveCartItem(): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary: 'Remove a course from the authenticated actor’s current Cart' }),
    commonProblems(),
    mutationRequirements(),
    ApiParam({ name: 'courseId', schema: { type: 'string', format: 'uuid' } }),
    ApiNoContentResponse({ description: 'The course was removed.' }),
    ApiNotFoundResponse(problem('The current Cart or its course was not found.')),
  );
}

export function ApiReserveCurrentCart(): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary: 'Reserve the entire current Cart or replay a completed reserve' }),
    commonProblems(),
    mutationRequirements(),
    ApiHeader({
      name: 'Idempotency-Key',
      required: true,
      schema: {
        type: 'string',
        minLength: 1,
        maxLength: RESERVE_IDEMPOTENCY_KEY_MAX_LENGTH,
        pattern: '^[ -~]+$',
      },
    }),
    ApiBody({
      required: true,
      schema: { type: 'object', additionalProperties: false, maxProperties: 0 },
    }),
    ApiCreatedResponse({ type: ReserveCartApiResponseDto }),
    ApiNotFoundResponse(problem('The Cart or a course referenced by it was not found.')),
    ApiConflictResponse(problem('The Cart cannot be reserved with the current inputs.')),
  );
}

function commonProblems(): MethodDecorator {
  return applyDecorators(
    ApiCookieAuth('preAuthSession'),
    ApiUnauthorizedResponse(problem('An authenticated session is required.')),
    ApiInternalServerErrorResponse(problem('An unexpected error occurred.')),
  );
}

function mutationRequirements(): MethodDecorator {
  return applyDecorators(
    ApiHeader({ name: 'X-CSRF-Token', required: true }),
    ApiBadRequestResponse(problem('The request is invalid.')),
    ApiForbiddenResponse(problem('CSRF validation failed.')),
  );
}

function problem(description: string): ApiResponseNoStatusOptions {
  return {
    description,
    content: { 'application/problem+json': { schema: { $ref: getSchemaPath(ProblemDetailsDto) } } },
  };
}
