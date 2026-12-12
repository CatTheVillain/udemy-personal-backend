import { applyDecorators } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiHeader,
  ApiInternalServerErrorResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiUnauthorizedResponse,
  getSchemaPath,
  type ApiResponseNoStatusOptions,
} from '@nestjs/swagger';

import { ProblemDetailsDto } from '#shared/http/problem-details';
import { EmptyCommerceCommandBodyDto } from '../dto/order-terminal.request.dto';
import { OrderTerminalApiResponseDto } from '../dto/order-terminal.response.dto';
import { COMMERCE_IDEMPOTENCY_KEY_MAX_LENGTH } from '../mappers/commerce-command-request';

export function ApiOrderTerminal(summary: string): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary }),
    ApiCookieAuth('preAuthSession'),
    ApiHeader({ name: 'X-CSRF-Token', required: true }),
    ApiHeader({
      name: 'Idempotency-Key',
      required: true,
      schema: {
        type: 'string',
        minLength: 1,
        maxLength: COMMERCE_IDEMPOTENCY_KEY_MAX_LENGTH,
        pattern: '^[ -~]+$',
      },
    }),
    ApiParam({ name: 'orderId', schema: { type: 'string', format: 'uuid' } }),
    ApiBody({
      required: true,
      schema: {
        type: 'object',
        additionalProperties: false,
        maxProperties: 0,
        allOf: [{ $ref: getSchemaPath(EmptyCommerceCommandBodyDto) }],
      },
    }),
    ApiOkResponse({ type: OrderTerminalApiResponseDto }),
    ApiBadRequestResponse(problem('The request is invalid.')),
    ApiUnauthorizedResponse(problem('An authenticated session is required.')),
    ApiForbiddenResponse(problem('CSRF validation failed.')),
    ApiNotFoundResponse(problem('The order was not found.')),
    ApiConflictResponse(problem('The command conflicts with the receipt or reservation state.')),
    ApiInternalServerErrorResponse(problem('An unexpected error occurred.')),
  );
}

function problem(description: string): ApiResponseNoStatusOptions {
  return {
    description,
    content: { 'application/problem+json': { schema: { $ref: getSchemaPath(ProblemDetailsDto) } } },
  };
}
