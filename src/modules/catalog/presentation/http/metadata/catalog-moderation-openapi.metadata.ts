import { applyDecorators } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiResponseNoStatusOptions,
  ApiUnauthorizedResponse,
  getSchemaPath,
} from '@nestjs/swagger';

import { ProblemDetailsDto } from '#shared/http/problem-details';
import {
  PublicationApiResponseDto,
  RollbackApiResponseDto,
  PublicVisibilityApiResponseDto,
  RevisionLifecycleApiResponseDto,
} from '../dto/catalog-moderation.response.dto';

export function ApiReviewCourseRevisionDocumentation(): MethodDecorator {
  return applyDecorators(
    ApiBody({ schema: REVIEW_COURSE_REVISION_REQUEST_SCHEMA }),
    moderationDocumentation(
      ApiOperation({ summary: 'Review the current submitted course revision' }),
      ApiOkResponse({ type: RevisionLifecycleApiResponseDto }),
      ApiNotFoundResponse(problem('The course or requested revision was not found.')),
      ApiConflictResponse(
        problem('The requested revision is not the current submitted candidate.'),
      ),
    ),
  );
}

export function ApiPublishCourseRevisionDocumentation(): MethodDecorator {
  return applyDecorators(
    ApiBody({ schema: PUBLISH_COURSE_REVISION_REQUEST_SCHEMA }),
    moderationDocumentation(
      ApiOperation({ summary: 'Publish the current accepted course revision' }),
      ApiOkResponse({ type: PublicationApiResponseDto }),
      ApiNotFoundResponse(problem('The course or requested revision was not found.')),
      ApiConflictResponse(
        problem('The requested revision is not current, accepted, or version-aligned.'),
      ),
    ),
  );
}

export function ApiChangePublicVisibilityDocumentation(): MethodDecorator {
  return applyDecorators(
    ApiBody({ schema: CHANGE_PUBLIC_VISIBILITY_REQUEST_SCHEMA }),
    moderationDocumentation(
      ApiOperation({ summary: 'Change public visibility for a published course' }),
      ApiOkResponse({ type: PublicVisibilityApiResponseDto }),
      ApiNotFoundResponse(problem('The requested course was not found.')),
      ApiConflictResponse(problem('The visibility state or requested transition is not current.')),
    ),
  );
}

export function ApiRollbackMinorCorrectionDocumentation(): MethodDecorator {
  return applyDecorators(
    ApiBody({ schema: ROLLBACK_MINOR_CORRECTION_REQUEST_SCHEMA }),
    moderationDocumentation(
      ApiOperation({ summary: 'Roll back the current minor correction to its immediate source' }),
      ApiOkResponse({ type: RollbackApiResponseDto }),
      ApiNotFoundResponse(problem('The course or requested revision was not found.')),
      ApiConflictResponse(problem('The correction source or course version is no longer current.')),
    ),
  );
}

const REVIEW_COURSE_REVISION_REQUEST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['decision'],
  properties: {
    decision: { type: 'string', enum: ['ACCEPT', 'RETURN'] },
    resolvedClassification: {
      type: 'string',
      nullable: true,
      maxLength: 64,
      description:
        'Known labels are MINOR, ADDITIVE, and SUBSTANTIAL; another string resolves to SUBSTANTIAL for ACCEPT.',
    },
    reason: { type: 'string', nullable: true, maxLength: 5000, pattern: '^[^\u0000]*$' },
  },
};

const PUBLISH_COURSE_REVISION_REQUEST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['expectedCourseVersion'],
  properties: {
    expectedCourseVersion: { type: 'integer', minimum: 0, maximum: 2147483647 },
  },
};

const ROLLBACK_MINOR_CORRECTION_REQUEST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['expectedCourseVersion'],
  properties: {
    expectedCourseVersion: { type: 'integer', minimum: 0, maximum: 2147483647 },
    reason: { type: 'string', nullable: true, maxLength: 5000, pattern: '^[^\u0000]*$' },
  },
};

const UUID_V4_SCHEMA = {
  type: 'string',
  format: 'uuid',
  description: 'UUID v4 of a stable lesson.',
  pattern: '^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-4[0-9A-Fa-f]{3}-[89ABab][0-9A-Fa-f]{3}-[0-9A-Fa-f]{12}$',
};

const CHANGE_PUBLIC_VISIBILITY_REQUEST_SCHEMA = {
  oneOf: [
    visibilityActionSchema('UNLIST'),
    visibilityActionSchema('RELIST'),
    visibilityActionSchema('RESTORE_RESTRICTION'),
    visibilityActionSchema('RESTRICT_WHOLE_COURSE', ['reason']),
    visibilityActionSchema('RESTRICT_AFFECTED_LESSONS', ['reason', 'affectedStableLessonIds']),
  ],
};

function visibilityActionSchema(
  action: string,
  extraRequired: readonly string[] = [],
): Record<string, unknown> {
  const restrictionProperties =
    action === 'RESTRICT_WHOLE_COURSE'
      ? { reason: { type: 'string', enum: ['SIGNIFICANT_ERROR', 'DANGEROUS_OR_RIGHTS'] } }
      : action === 'RESTRICT_AFFECTED_LESSONS'
        ? {
            reason: { type: 'string', enum: ['SIGNIFICANT_ERROR', 'DANGEROUS_OR_RIGHTS'] },
            affectedStableLessonIds: {
              type: 'array',
              description: 'Lesson ID uniqueness is case-insensitive.',
              minItems: 1,
              items: UUID_V4_SCHEMA,
              uniqueItems: true,
            },
          }
        : {};
  return {
    type: 'object',
    additionalProperties: false,
    required: ['action', 'expectedCourseVersion', ...extraRequired],
    properties: {
      action: { type: 'string', enum: [action] },
      expectedCourseVersion: { type: 'integer', minimum: 0, maximum: 2147483647 },
      ...restrictionProperties,
    },
  };
}

function moderationDocumentation(
  operation: MethodDecorator,
  success: MethodDecorator,
  notFound: MethodDecorator,
  conflict: MethodDecorator,
): MethodDecorator {
  return applyDecorators(
    operation,
    ApiCookieAuth('preAuthSession'),
    ApiHeader({ name: 'X-CSRF-Token', required: true }),
    ApiHeader({ name: 'Origin', required: true }),
    success,
    ApiBadRequestResponse(problem('The moderation command is invalid.')),
    ApiUnauthorizedResponse(
      problem('The authenticated session is missing, invalid, expired, or revoked.'),
    ),
    ApiForbiddenResponse(problem('The CSRF token, Origin, or moderator right is not accepted.')),
    notFound,
    conflict,
  );
}

function problem(description: string): ApiResponseNoStatusOptions {
  return {
    description,
    content: { 'application/problem+json': { schema: { $ref: getSchemaPath(ProblemDetailsDto) } } },
  };
}
