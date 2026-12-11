import { applyDecorators } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiExtraModels,
  ApiForbiddenResponse,
  ApiHeader,
  ApiOkResponse,
  ApiNotFoundResponse,
  ApiOperation,
  ApiResponseNoStatusOptions,
  ApiSchema,
  ApiServiceUnavailableResponse,
  ApiUnauthorizedResponse,
  getSchemaPath,
  type ApiSchemaOptions,
  type SchemaObject,
} from '@nestjs/swagger';

import { ProblemDetailsDto } from '#shared/http/problem-details';
import { AuthorCourseApiResponseDto } from '../dto/catalog-authoring.response.dto';
import { RevisionLifecycleApiResponseDto } from '../dto/catalog-moderation.response.dto';

export function ApiCreateCourseDocumentation(): MethodDecorator {
  return authoringDocumentation(
    applyDecorators(
      ApiOperation({ summary: 'Create an immutable initial course draft' }),
      authoredSnapshotBody(INITIAL_REVISION_REQUEST_SCHEMA),
    ),
    ApiCreatedResponse({ type: AuthorCourseApiResponseDto }),
  );
}

export function ApiReplaceInitialCandidateDocumentation(): MethodDecorator {
  return authoringDocumentation(
    applyDecorators(
      ApiOperation({ summary: 'Replace the current immutable initial course draft' }),
      authoredSnapshotBody(INITIAL_REVISION_REQUEST_SCHEMA),
    ),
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
      ApiConflictResponse(
        problem('The revision is no longer the current draft or opted-in Media is not ready.'),
      ),
    ),
    ApiServiceUnavailableResponse(problem('Exact Media readiness cannot be established.')),
  );
}

export function ApiRequestLaterRevisionDocumentation(): MethodDecorator {
  return applyDecorators(
    authoredSnapshotBody(REQUEST_LATER_REVISION_REQUEST_SCHEMA),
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

// Swagger 11.4.7 merges ApiSchema metadata into the generated component.
const NEW_FILE_MEDIA_SOURCE_SCHEMA = {
  name: 'NewFileMediaSource',
  title: 'NewFileMediaSource',
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'contentKind', 'expectedSha256', 'expectedByteLength'],
  properties: {
    kind: { type: 'string', enum: ['NEW_FILE'] },
    contentKind: { type: 'string', enum: ['VIDEO', 'PDF'] },
    expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    expectedByteLength: {
      type: 'integer',
      minimum: 1,
      maximum: 268435456,
      description: 'VIDEO: at most 256 MiB. PDF: at most 25 MiB.',
    },
  },
} satisfies ApiSchemaOptions & SchemaObject;

@ApiSchema(NEW_FILE_MEDIA_SOURCE_SCHEMA)
class NewFileMediaSource {}

const NEW_TEXT_MEDIA_SOURCE_SCHEMA = {
  name: 'NewTextMediaSource',
  title: 'NewTextMediaSource',
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'markdown'],
  properties: {
    kind: { type: 'string', enum: ['NEW_TEXT'] },
    markdown: {
      type: 'string',
      minLength: 1,
      maxLength: 16384,
      description: 'Nonblank Markdown up to 16,384 UTF-8 bytes.',
    },
  },
} satisfies ApiSchemaOptions & SchemaObject;

@ApiSchema(NEW_TEXT_MEDIA_SOURCE_SCHEMA)
class NewTextMediaSource {}

const MEDIA_SOURCE_MAPPING = {
  NEW_FILE: getSchemaPath(NewFileMediaSource),
  NEW_TEXT: getSchemaPath(NewTextMediaSource),
};

const MEDIA_SOURCE_SCHEMA = {
  title: 'LessonMediaSource',
  description: 'An opted-in lesson omits contentProvenanceId, including an explicit null.',
  discriminator: { propertyName: 'kind', mapping: MEDIA_SOURCE_MAPPING },
  oneOf: [{ $ref: MEDIA_SOURCE_MAPPING.NEW_FILE }, { $ref: MEDIA_SOURCE_MAPPING.NEW_TEXT }],
};

const LESSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'order'],
  not: { required: ['mediaSource', 'contentProvenanceId'] },
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 200, pattern: '^[^\u0000]*$' },
    order: { type: 'integer', minimum: 0, maximum: 2147483647 },
    contentProvenanceId: {
      type: 'string',
      nullable: true,
      maxLength: 512,
      pattern: '^[^\u0000]*$',
    },
    mediaSource: MEDIA_SOURCE_SCHEMA,
  },
};

const INITIAL_REVISION_REQUEST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'price', 'lessons'],
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 200 },
    description: { type: 'string', nullable: true, maxLength: 5000 },
    price: {
      type: 'object',
      additionalProperties: false,
      required: ['amount', 'currency'],
      properties: {
        amount: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
        currency: { type: 'string', pattern: '^[A-Z]{3}$' },
      },
    },
    lessons: { type: 'array', minItems: 1, maxItems: 200, items: LESSON_SCHEMA },
  },
};

const REQUEST_LATER_REVISION_REQUEST_SCHEMA = {
  ...INITIAL_REVISION_REQUEST_SCHEMA,
  required: ['basePublishedRevisionId', ...INITIAL_REVISION_REQUEST_SCHEMA.required],
  properties: {
    ...INITIAL_REVISION_REQUEST_SCHEMA.properties,
    basePublishedRevisionId: UUID_V4_SCHEMA,
    title: { ...INITIAL_REVISION_REQUEST_SCHEMA.properties.title, pattern: '^[^\u0000]*$' },
    description: {
      ...INITIAL_REVISION_REQUEST_SCHEMA.properties.description,
      pattern: '^[^\u0000]*$',
    },
    lessons: {
      ...INITIAL_REVISION_REQUEST_SCHEMA.properties.lessons,
      items: {
        ...LESSON_SCHEMA,
        properties: {
          ...LESSON_SCHEMA.properties,
          stableLessonId: {
            ...UUID_V4_SCHEMA,
            description:
              'Optional retained stable lesson ID; omitted lessons receive a new server identity.',
          },
        },
      },
    },
  },
};

function authoredSnapshotBody(schema: SchemaObject): MethodDecorator {
  return applyDecorators(
    ApiExtraModels(NewFileMediaSource, NewTextMediaSource),
    ApiBody({ schema }),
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
