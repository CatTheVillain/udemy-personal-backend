import { applyDecorators } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponseNoStatusOptions,
  ApiUnauthorizedResponse,
  getSchemaPath,
} from '@nestjs/swagger';

import { ProblemDetailsDto } from '#shared/http/problem-details';
import {
  AuthorCourseDetailResponseDto,
  AuthorCourseListResponseDto,
} from '../dto/catalog-author-read.response.dto';

export function ApiListAuthorCoursesDocumentation(): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary: 'List courses owned by the authenticated instructor' }),
    ApiCookieAuth('preAuthSession'),
    ApiQuery({
      name: 'page',
      required: false,
      schema: { type: 'integer', minimum: 1, default: 1 },
    }),
    ApiQuery({
      name: 'limit',
      required: false,
      schema: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
    }),
    ApiQuery({ name: 'search', required: false, type: String, minLength: 1, maxLength: 200 }),
    ApiQuery({
      name: 'state',
      required: false,
      enum: ['DRAFT', 'SUBMITTED', 'ACCEPTED', 'RETURNED', 'SUPERSEDED'],
    }),
    ApiQuery({ name: 'sort', required: false, enum: ['updatedAt:DESC'] }),
    ApiQuery({
      name: 'select',
      required: false,
      enum: [
        'courseId,currentInitialCandidateId,currentPublishedRevisionId,courseVersion,updatedAt',
      ],
    }),
    ApiOkResponse({ type: AuthorCourseListResponseDto }),
    authorReadProblems(),
  );
}

export function ApiGetAuthorCourseDocumentation(): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary: 'Get a course owned by the authenticated instructor' }),
    ApiCookieAuth('preAuthSession'),
    ApiParam({ name: 'courseId', schema: { type: 'string', format: 'uuid' } }),
    ApiOkResponse({ type: AuthorCourseDetailResponseDto }),
    detailReadProblems(),
    ApiNotFoundResponse(problem('The requested course was not found.')),
  );
}

function authorReadProblems(): MethodDecorator {
  return applyDecorators(
    ApiBadRequestResponse(problem('The Catalog author query is invalid.')),
    ApiUnauthorizedResponse(problem('An authenticated session is required.')),
    ApiForbiddenResponse(problem('The current identity lacks the instructor capability.')),
  );
}

function detailReadProblems(): MethodDecorator {
  return applyDecorators(
    ApiBadRequestResponse(problem('The Catalog course identifier is invalid.')),
    ApiUnauthorizedResponse(problem('An authenticated session is required.')),
    ApiForbiddenResponse(
      problem('The current identity lacks the instructor capability or does not own this course.'),
    ),
  );
}

function problem(description: string): ApiResponseNoStatusOptions {
  return {
    description,
    content: { 'application/problem+json': { schema: { $ref: getSchemaPath(ProblemDetailsDto) } } },
  };
}
