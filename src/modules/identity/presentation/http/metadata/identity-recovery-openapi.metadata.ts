import { applyDecorators } from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiInternalServerErrorResponse,
  ApiNoContentResponse,
  ApiOperation,
  ApiResponseNoStatusOptions,
  HeadersObject,
  getSchemaPath,
} from '@nestjs/swagger';

import { ProblemDetailsDto } from '#shared/http/problem-details';
import { PasswordResetAcceptedApiResponseDto } from '../dto/password-recovery.dto';

const NO_STORE_HEADERS: HeadersObject = {
  'Cache-Control': { schema: { type: 'string', enum: ['no-store'] } },
};

export function ApiPasswordResetRequestDocumentation(): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary: 'Request password recovery', security: [] }),
    optionalOrigin(),
    ApiAcceptedResponse({
      description: 'Acknowledges receipt of the request only.',
      type: PasswordResetAcceptedApiResponseDto,
      headers: NO_STORE_HEADERS,
    }),
    ApiBadRequestResponse(problem('Invalid request body.')),
    ApiForbiddenResponse(problem('Disallowed origin.')),
  );
}

export function ApiPasswordResetCompletionDocumentation(): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary: 'Reset a password with a one-time token', security: [] }),
    optionalOrigin(),
    ApiNoContentResponse({
      description: 'Password updated and authenticated sessions revoked.',
      headers: NO_STORE_HEADERS,
    }),
    ApiBadRequestResponse(problem('Invalid request body or password_reset_token_invalid.')),
    ApiForbiddenResponse(problem('Disallowed origin.')),
    ApiInternalServerErrorResponse(problem('The password reset could not be completed.')),
  );
}

function optionalOrigin(): MethodDecorator {
  return ApiHeader({
    name: 'Origin',
    required: false,
    description: 'Optional configured browser origin.',
    schema: { type: 'string' },
  });
}

function problem(description: string): ApiResponseNoStatusOptions {
  return {
    description,
    content: { 'application/problem+json': { schema: { $ref: getSchemaPath(ProblemDetailsDto) } } },
    headers: NO_STORE_HEADERS,
  };
}
