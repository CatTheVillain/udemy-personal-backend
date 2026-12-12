import { applyDecorators } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiHeader,
  ApiInternalServerErrorResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiUnauthorizedResponse,
  getSchemaPath,
  type ApiResponseNoStatusOptions,
} from '@nestjs/swagger';

import { ProblemDetailsDto } from '#shared/http/problem-details';
import { SetLessonProgressRequestDto } from '../dto/learning.request.dto';
import {
  LearningCurriculumResponseDto,
  LessonProgressResponseDto,
  MyLearningResponseDto,
} from '../dto/learning.response.dto';

export function ApiListMyLearning(): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary: 'List the authenticated learner’s enrollment history' }),
    commonProblems(),
    ApiQuery({
      name: 'page',
      required: false,
      schema: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER, default: 1 },
    }),
    ApiQuery({
      name: 'limit',
      required: false,
      schema: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
    }),
    ApiOkResponse({ type: MyLearningResponseDto }),
  );
}

export function ApiGetLearningCurriculum(): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary: 'Read the authorized curriculum for an enrollment' }),
    commonProblems(),
    enrollmentProblems(),
    ApiOkResponse({ type: LearningCurriculumResponseDto }),
  );
}

export function ApiGetLessonProgress(): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary: 'Read progress for an authorized lesson' }),
    commonProblems(),
    enrollmentProblems(),
    stableLessonParam(),
    ApiOkResponse({ type: LessonProgressResponseDto }),
  );
}

export function ApiSetLessonProgress(): MethodDecorator {
  return applyDecorators(
    ApiOperation({ summary: 'Complete or undo completion of an authorized lesson' }),
    commonProblems(),
    enrollmentProblems(),
    stableLessonParam(),
    ApiHeader({ name: 'x-csrf-token', required: true }),
    ApiBody({ type: SetLessonProgressRequestDto }),
    ApiOkResponse({ type: LessonProgressResponseDto }),
  );
}

function commonProblems(): MethodDecorator {
  return applyDecorators(
    ApiCookieAuth('preAuthSession'),
    ApiBadRequestResponse(problem('The request is invalid.')),
    ApiUnauthorizedResponse(problem('An authenticated session is required.')),
    ApiInternalServerErrorResponse(problem('An unexpected error occurred.')),
  );
}

function enrollmentProblems(): MethodDecorator {
  return applyDecorators(
    ApiParam({ name: 'enrollmentTarget', schema: { type: 'string', format: 'uuid' } }),
    ApiForbiddenResponse(problem('Access is denied.')),
    ApiNotFoundResponse(problem('The enrollment or lesson was not found.')),
  );
}

function stableLessonParam(): MethodDecorator {
  return ApiParam({ name: 'stableLessonId', schema: { type: 'string', format: 'uuid' } });
}

function problem(description: string): ApiResponseNoStatusOptions {
  return {
    description,
    content: { 'application/problem+json': { schema: { $ref: getSchemaPath(ProblemDetailsDto) } } },
  };
}
