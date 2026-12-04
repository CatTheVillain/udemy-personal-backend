import { applyDecorators } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiOkResponse,
  ApiNotFoundResponse,
  ApiOperation,
  ApiResponseNoStatusOptions,
  ApiUnauthorizedResponse,
  getSchemaPath,
} from '@nestjs/swagger';

import { ProblemDetailsDto } from '#shared/http/problem-details';
import { AuthorCourseApiResponseDto } from '../dto/catalog-authoring.response.dto';
import { RevisionLifecycleApiResponseDto } from '../dto/catalog-moderation.response.dto';

export function ApiCreateCourseDocumentation(): MethodDecorator {
  return authoringDocumentation(
    ApiOperation({ summary: 'Create an immutable initial course draft' }),
    ApiCreatedResponse({ type: AuthorCourseApiResponseDto }),
  );
}

export function ApiReplaceInitialCandidateDocumentation(): MethodDecorator {
  return authoringDocumentation(
    ApiOperation({ summary: 'Replace the current immutable initial course draft' }),
    ApiCreatedResponse({ type: AuthorCourseApiResponseDto }),
    ApiNotFoundResponse(problem('The course or requested initial candidate was not found.')),
    ApiConflictResponse(problem('The requested initial candidate is no longer current.')),
  );
}

export function ApiSubmitCourseRevisionDocumentation(): MethodDecorator {
  return applyDecorators(
    ApiBody({
      required: true,
      schema: { type: 'object', additionalProperties: false, maxProperties: 0 },
    }),
    authoringDocumentation(
      ApiOperation({ summary: 'Submit the current immutable initial course draft' }),
      ApiOkResponse({ type: RevisionLifecycleApiResponseDto }),
      ApiNotFoundResponse(problem('The course or requested revision was not found.')),
      ApiConflictResponse(problem('The requested revision is no longer the current draft.')),
    ),
  );
}

function authoringDocumentation(
  operation: MethodDecorator,
  success: MethodDecorator,
  notFound?: MethodDecorator,
  conflict?: MethodDecorator,
): MethodDecorator {
  return applyDecorators(
    operation,
    ApiCookieAuth('preAuthSession'),
    ApiHeader({ name: 'X-CSRF-Token', required: true }),
    ApiHeader({ name: 'Origin', required: true }),
    success,
    ApiBadRequestResponse(problem('The authored snapshot is invalid.')),
    ApiUnauthorizedResponse(
      problem('The authenticated session is missing, invalid, expired, or revoked.'),
    ),
    ApiForbiddenResponse(
      problem('The CSRF token, Origin, instructor right, or course ownership is not accepted.'),
    ),
    ...(notFound === undefined ? [] : [notFound]),
    ...(conflict === undefined ? [] : [conflict]),
  );
}

function problem(description: string): ApiResponseNoStatusOptions {
  return {
    description,
    content: { 'application/problem+json': { schema: { $ref: getSchemaPath(ProblemDetailsDto) } } },
  };
}
