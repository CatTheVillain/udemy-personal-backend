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
      ApiOperation({ summary: 'Submit the current immutable course revision draft' }),
      ApiOkResponse({ type: RevisionLifecycleApiResponseDto }),
      ApiNotFoundResponse(problem('The course or requested revision was not found.')),
      ApiConflictResponse(problem('The requested revision is no longer the current draft.')),
    ),
  );
}

export function ApiRequestLaterRevisionDocumentation(): MethodDecorator {
  return applyDecorators(
    ApiBody({ schema: REQUEST_LATER_REVISION_REQUEST_SCHEMA }),
    authoringDocumentation(
      ApiOperation({ summary: 'Request a source-bound immutable later course revision' }),
      ApiCreatedResponse({ type: RevisionLifecycleApiResponseDto }),
      ApiNotFoundResponse(problem('The course was not found.')),
      ApiConflictResponse(
        problem(
          'The selected published source is no longer current or a retained lesson identity is unavailable.',
        ),
      ),
    ),
  );
}

const UUID_V4_SCHEMA = {
  type: 'string',
  format: 'uuid',
  pattern: '^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-4[0-9A-Fa-f]{3}-[89ABab][0-9A-Fa-f]{3}-[0-9A-Fa-f]{12}$',
};

const REQUEST_LATER_REVISION_REQUEST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['basePublishedRevisionId', 'title', 'price', 'lessons'],
  properties: {
    basePublishedRevisionId: UUID_V4_SCHEMA,
    title: { type: 'string', minLength: 1, maxLength: 200, pattern: '^[^\u0000]*$' },
    description: {
      type: 'string',
      nullable: true,
      maxLength: 5000,
      pattern: '^[^\u0000]*$',
    },
    price: {
      type: 'object',
      additionalProperties: false,
      required: ['amount', 'currency'],
      properties: {
        amount: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
        currency: { type: 'string', pattern: '^[A-Z]{3}$' },
      },
    },
    lessons: {
      type: 'array',
      minItems: 1,
      maxItems: 200,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'order'],
        properties: {
          stableLessonId: {
            ...UUID_V4_SCHEMA,
            description:
              'Optional retained stable lesson ID; omitted lessons receive a new server identity.',
          },
          title: { type: 'string', minLength: 1, maxLength: 200, pattern: '^[^\u0000]*$' },
          order: { type: 'integer', minimum: 0, maximum: 2147483647 },
          contentProvenanceId: {
            type: 'string',
            nullable: true,
            maxLength: 512,
            pattern: '^[^\u0000]*$',
          },
        },
      },
    },
  },
};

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
