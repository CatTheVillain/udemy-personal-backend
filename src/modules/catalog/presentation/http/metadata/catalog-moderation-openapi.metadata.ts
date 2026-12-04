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
  RevisionLifecycleApiResponseDto,
} from '../dto/catalog-moderation.response.dto';

export function ApiReviewCourseRevisionDocumentation(): MethodDecorator {
  return applyDecorators(
    ApiBody({ schema: REVIEW_COURSE_REVISION_REQUEST_SCHEMA }),
    moderationDocumentation(
      ApiOperation({ summary: 'Review the current submitted initial course revision' }),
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
      ApiOperation({ summary: 'Publish the current accepted initial course revision' }),
      ApiOkResponse({ type: PublicationApiResponseDto }),
      ApiNotFoundResponse(problem('The course or requested revision was not found.')),
      ApiConflictResponse(
        problem('The requested revision is not current, accepted, or version-aligned.'),
      ),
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
    reason: { type: 'string', nullable: true, maxLength: 5000 },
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
