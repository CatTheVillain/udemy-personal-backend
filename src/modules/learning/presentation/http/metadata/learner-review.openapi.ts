import { applyDecorators } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiCookieAuth,
  ApiExtraModels,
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
import { UpsertLearnerReviewRequestDto } from '../dto/learner-review.request.dto';
import { LearnerReviewApiResponseDto } from '../dto/learner-review.response.dto';

export function ApiGetOwnLearnerReview(): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary: 'Read the authenticated learner’s private course review' }),
    learnerReviewResponses(),
    ApiForbiddenResponse(problem('The learner cannot review the course.')),
    ApiNotFoundResponse(problem('The authenticated learner has no review for the course.')),
  );
}

export function ApiUpsertLearnerReview(): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary: 'Save the authenticated learner’s course rating and review text' }),
    learnerReviewResponses(),
    ApiForbiddenResponse(
      problem('The learner cannot review the course or CSRF validation failed.'),
    ),
    ApiHeader({ name: 'x-csrf-token', required: true }),
    ApiExtraModels(UpsertLearnerReviewRequestDto),
    ApiBody({
      required: true,
      schema: {
        type: 'object',
        allOf: [{ $ref: getSchemaPath(UpsertLearnerReviewRequestDto) }],
        maxProperties: 2,
      },
    }),
  );
}

function learnerReviewResponses(): MethodDecorator {
  return applyDecorators(
    ApiExtraModels(ProblemDetailsDto),
    ApiCookieAuth('preAuthSession'),
    ApiParam({ name: 'courseId', required: true, schema: { type: 'string', format: 'uuid' } }),
    ApiOkResponse({
      type: LearnerReviewApiResponseDto,
      headers: { 'Cache-Control': { schema: { type: 'string', example: 'no-store' } } },
    }),
    ApiBadRequestResponse(problem('The request is invalid.')),
    ApiUnauthorizedResponse(problem('An authenticated session is required.')),
    ApiInternalServerErrorResponse(problem('An unexpected error occurred.')),
  );
}

function problem(description: string): ApiResponseNoStatusOptions {
  return {
    description,
    content: { 'application/problem+json': { schema: { $ref: getSchemaPath(ProblemDetailsDto) } } },
  };
}
