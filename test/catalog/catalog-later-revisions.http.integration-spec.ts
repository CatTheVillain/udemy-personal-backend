import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';

import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import request, { Response, Test } from 'supertest';
import { DataSource, QueryRunner } from 'typeorm';

import { AppModule } from '../../src/app.module';
import { CatalogAuthoringService } from '../../src/modules/catalog/application/services/catalog-authoring.service';
import { AcquiredRevisionMinorResolver } from '../../src/modules/catalog/application/services/acquired-revision-minor-resolver';
import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import { TypeOrmEffectiveMinorRevisionRepository } from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-effective-minor-revision.repository';
import { configureApplication } from '../../src/main';
import {
  expectCatalogMediaSources,
  INVALID_MEDIA_SOURCE_LESSONS,
  MEDIA_SOURCE_LESSONS,
  TEXT_SOURCE_LESSON,
  readMediaMemberships,
  readMediaAuthoringRowCounts,
} from '../fixtures/catalog-media-source.fixture';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  IsolatedPostgresPlan,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';

const ORIGIN = 'http://localhost:4200';
const PASSWORD = 'literal valid password';
const NUL_FREE_PATTERN = '^[^\\u0000]*$';
const REQUEST_DEADLINE_MS = 15_000;

interface AuthenticatedActor {
  readonly cookie: string;
  readonly csrfToken: string;
  readonly userId: string;
}

interface InitialCourse {
  readonly courseId: string;
  readonly courseVersion: number;
  readonly currentInitialCandidateId: string;
}

interface PublishedCourse {
  readonly courseId: string;
  readonly courseVersion: number;
  readonly publishedRevisionId: string;
}

interface LaterLessonRequest {
  readonly title: string;
  readonly order: number;
  readonly contentProvenanceId: null;
  readonly stableLessonId?: string;
}

interface PostgreSqlActivityRow {
  readonly query?: unknown;
  readonly wait_event_type?: unknown;
  readonly blocking_pids?: unknown;
}

interface OpenApiSchema {
  readonly $ref?: string;
  readonly type?: string;
  readonly nullable?: boolean;
  readonly pattern?: string;
  readonly additionalProperties?: boolean;
  readonly required?: readonly string[];
  readonly properties?: Record<string, OpenApiSchema>;
  readonly items?: OpenApiSchema;
  readonly oneOf?: readonly OpenApiSchema[];
  readonly discriminator?: OpenApiDiscriminator;
  readonly not?: OpenApiSchema;
}

interface OpenApiDiscriminator {
  readonly propertyName: string;
  readonly mapping?: Record<string, string>;
}

interface OpenApiResponse {
  readonly content?: Record<string, unknown>;
  readonly headers?: Record<string, unknown>;
}

interface OpenApiOperation {
  readonly requestBody?: {
    readonly content?: Record<string, { readonly schema?: OpenApiSchema }>;
  };
  readonly responses?: Record<string, OpenApiResponse>;
}

type LaterRevisionClassification = 'MINOR' | 'ADDITIVE' | 'SUBSTANTIAL';
type CatalogCapability = 'content_moderator' | 'instructor';

describe('Catalog later revisions HTTP', () => {
  let app: INestApplication;
  let observer: DataSource;
  let plan: IsolatedPostgresPlan;
  let cleanup: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    plan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(randomBytes(32).toString('hex'), await loopbackPort()),
    );
    const run = await startIsolatedPostgres(plan);
    cleanup = (): Promise<void> => run.cleanup();
    await run.migrate({ createDataSource: createIdentityDataSource });
    applyEnvironment(plan);
    observer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await observer.initialize();
  });

  beforeEach(async () => {
    app = await NestFactory.create(AppModule, { abortOnError: false, logger: false });
    configureApplication(app);
    await app.init();
  });

  afterEach(async () => {
    if (app !== undefined) await app.close();
  });

  afterAll(async () => {
    const results = await Promise.allSettled([
      observer?.isInitialized ? observer.destroy() : Promise.resolve(),
      cleanup?.() ?? Promise.resolve(),
    ]);
    const failed = results.find((result) => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  });

  it('L1 creates a source-bound immutable later DRAFT from the current published revision', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const published = await createPublishedInitial(app, instructor, moderator);

    const response = await request(app.getHttpServer())
      .post(`/api/v1/courses/${published.courseId}/revisions`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({
        basePublishedRevisionId: published.publishedRevisionId,
        title: 'Later correction',
        description: null,
        price: { amount: 0, currency: 'USD' },
        lessons: [{ title: 'Retained lesson', order: 0, contentProvenanceId: null }],
      })
      .expect(201);

    expect(response.body.data).toEqual(
      expect.objectContaining({
        courseId: published.courseId,
        lifecycle: 'DRAFT',
      }),
    );
    const revisionId = response.body.data?.revisionId;
    if (typeof revisionId !== 'string') throw new Error('Expected later revision identifier.');
    const rows = await observer.query(
      `SELECT current_published_revision_id, course_version
       FROM "${plan.schemaName}".catalog_courses WHERE id = $1`,
      [published.courseId],
    );
    expect(rows).toEqual([
      {
        current_published_revision_id: published.publishedRevisionId,
        course_version: published.courseVersion,
      },
    ]);
    const revisionRows = await observer.query(
      `SELECT id, initial_generation, kind, lifecycle, source_revision_id, base_course_version,
              minor_lineage_root_revision_id
       FROM "${plan.schemaName}".catalog_course_revisions WHERE id = $1`,
      [revisionId],
    );
    expect(revisionRows).toEqual([
      {
        id: revisionId,
        initial_generation: null,
        kind: 'PENDING_LATER',
        lifecycle: 'DRAFT',
        source_revision_id: published.publishedRevisionId,
        base_course_version: published.courseVersion,
        minor_lineage_root_revision_id: published.publishedRevisionId,
      },
    ]);
    await expect(
      observer.query(
        `UPDATE "${plan.schemaName}".catalog_course_revisions SET kind = 'MINOR' WHERE id = $1`,
        [revisionId],
      ),
    ).rejects.toMatchObject({ code: 'P0001' });
    const historyRows = await observer.query(
      `SELECT COUNT(*)::integer AS count
       FROM "${plan.schemaName}".catalog_course_publication_history WHERE course_id = $1`,
      [published.courseId],
    );
    expect(historyRows).toEqual([{ count: 1 }]);
  });

  it('later authoring associates retained and fresh IDs in its exact revision and gates submit', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const published = await createPublishedInitial(app, instructor, moderator);
    const original = await readMediaMemberships(
      observer,
      plan.schemaName,
      published.publishedRevisionId,
    );
    const retained = original[0];
    if (retained === undefined) throw new Error('Expected the published legacy membership.');
    expect(retained.content_provenance_id).toBeNull();

    const created = await requestLaterMediaRevision(
      app,
      instructor,
      published,
      MEDIA_SOURCE_LESSONS.map((lesson) =>
        lesson.order === 0 ? { ...lesson, stableLessonId: retained.stable_lesson_id } : lesson,
      ),
    ).expect(201);
    const revisionId = readRevisionId(created);
    expect(created.body.data).toEqual(
      expect.objectContaining({ courseId: published.courseId, lifecycle: 'DRAFT' }),
    );
    const members = await readMediaMemberships(observer, plan.schemaName, revisionId);
    expect(members.map((member) => member.stable_lesson_id)).toEqual([
      retained.stable_lesson_id,
      expect.any(String),
      expect.any(String),
    ]);
    expect(new Set(members.map((member) => member.stable_lesson_id)).size).toBe(3);
    expect(new Set(members.map((member) => member.content_provenance_id)).size).toBe(3);
    await expectCatalogMediaSources(observer, plan.schemaName, {
      courseId: published.courseId,
      revisionId,
    });
    const blocked = await submitLaterMediaRevision(app, instructor, published, revisionId).expect(
      409,
    );
    expect(blocked.body.code).toBe('MEDIA_SOURCE_NOT_READY');
    expect(
      await observer.query(
        `SELECT lifecycle, submitted_at FROM "${plan.schemaName}".catalog_course_revisions WHERE id = $1`,
        [revisionId],
      ),
    ).toEqual([{ lifecycle: 'DRAFT', submitted_at: null }]);

    const ready = await requestLaterMediaRevision(app, instructor, published, [
      { ...TEXT_SOURCE_LESSON, order: 0 },
    ]).expect(201);
    const textRevisionId = readRevisionId(ready);
    const submitted = await submitLaterMediaRevision(
      app,
      instructor,
      published,
      textRevisionId,
    ).expect(200);
    expect(Object.keys(submitted.body.data).sort()).toEqual([
      'courseId',
      'courseVersion',
      'lifecycle',
      'resolvedClassification',
      'reviewedAt',
      'revisionId',
      'submittedAt',
    ]);
    expect(submitted.body.data).toEqual(
      expect.objectContaining({
        courseId: published.courseId,
        revisionId: textRevisionId,
        lifecycle: 'SUBMITTED',
      }),
    );
    expect(
      await readMediaMemberships(observer, plan.schemaName, published.publishedRevisionId),
    ).toEqual(original);
    expect(
      await observer.query(
        `SELECT current_published_revision_id, course_version
         FROM "${plan.schemaName}".catalog_courses WHERE id = $1`,
        [published.courseId],
      ),
    ).toEqual([
      {
        current_published_revision_id: published.publishedRevisionId,
        course_version: published.courseVersion,
      },
    ]);
  });

  it('later authoring rejects malformed or foreign declarations without durable writes', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const otherInstructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const published = await createPublishedInitial(app, instructor, moderator);
    const foreign = await createPublishedInitial(app, otherInstructor, moderator);
    const foreignMembers = await readMediaMemberships(
      observer,
      plan.schemaName,
      foreign.publishedRevisionId,
    );
    const foreignLesson = foreignMembers[0];
    if (foreignLesson === undefined) throw new Error('Expected a foreign legacy membership.');
    const legacy = await requestLaterMediaRevision(app, instructor, published, [
      { title: 'Omitted provenance', order: 0 },
      { title: 'Explicit null provenance', order: 1, contentProvenanceId: null },
      { title: 'Legacy opaque', order: 2, contentProvenanceId: 'Legacy-Opaque' },
    ]).expect(201);
    const legacyRevisionId = readRevisionId(legacy);
    const legacyMembers = await readMediaMemberships(observer, plan.schemaName, legacyRevisionId);
    expect(legacyMembers.map((member) => member.content_provenance_id)).toEqual([
      null,
      null,
      'Legacy-Opaque',
    ]);
    const before = await readMediaAuthoringRowCounts(observer, plan.schemaName);
    await requestLaterMediaRevision(app, otherInstructor, published, MEDIA_SOURCE_LESSONS).expect(
      403,
    );
    const foreignIdentity = await requestLaterMediaRevision(app, instructor, published, [
      { ...TEXT_SOURCE_LESSON, order: 0, stableLessonId: foreignLesson.stable_lesson_id },
      { ...TEXT_SOURCE_LESSON, order: 1 },
    ]).expect(409);
    expect(foreignIdentity.body.code).toBe('STALE_SOURCE');
    for (const invalid of INVALID_MEDIA_SOURCE_LESSONS) {
      const response = await requestLaterMediaRevision(app, instructor, published, [
        ...MEDIA_SOURCE_LESSONS,
        invalid,
      ]).expect(400);
      expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
      expect(response.body.code).toBe('validation_error');
    }
    expect(await readMediaAuthoringRowCounts(observer, plan.schemaName)).toEqual(before);
    expect(await readMediaMemberships(observer, plan.schemaName, legacyRevisionId)).toEqual(
      legacyMembers,
    );
    expect(
      await readMediaMemberships(observer, plan.schemaName, foreign.publishedRevisionId),
    ).toEqual(foreignMembers);
  });

  it('documents the same closed source union on all three authoring routes', async () => {
    const document = await request(app.getHttpServer()).get('/api/v1/docs-json').expect(200);
    const paths = document.body.paths as Record<string, Record<string, OpenApiOperation>>;
    const components = document.body.components.schemas as Record<string, OpenApiSchema>;
    const authoringPaths = [
      '/api/v1/courses',
      '/api/v1/courses/{courseId}/initial-candidates/{revisionId}/replace',
      '/api/v1/courses/{courseId}/revisions',
    ];
    const lessons = authoringPaths.map((path) => {
      const requestSchema = paths[path]?.post?.requestBody?.content?.['application/json']?.schema;
      return requestSchema?.properties?.lessons?.items;
    });
    expect(lessons.map((lesson) => [...(lesson?.not?.required ?? [])].sort())).toEqual(
      authoringPaths.map(() => ['contentProvenanceId', 'mediaSource']),
    );
    const declarations = lessons.map((lesson) => {
      expect(lesson?.required).not.toContain('mediaSource');
      return lesson?.properties?.mediaSource;
    });
    const [shared] = declarations;
    expect(declarations).toEqual([shared, shared, shared]);
    const declaration =
      shared?.$ref === undefined ? shared : resolveSourceSchemaReference(components, shared.$ref);
    expect(declaration?.discriminator?.propertyName).toBe('kind');
    const mapping = declaration?.discriminator?.mapping;
    expect(Object.keys(mapping ?? {}).sort()).toEqual(['NEW_FILE', 'NEW_TEXT']);
    const fileRef = mapping?.NEW_FILE;
    const textRef = mapping?.NEW_TEXT;
    expect(fileRef).not.toBe(textRef);
    expect(declaration?.oneOf).toHaveLength(2);
    expect(declaration?.oneOf).toEqual(
      expect.arrayContaining([{ $ref: fileRef }, { $ref: textRef }]),
    );

    const file = resolveSourceSchemaReference(components, fileRef);
    expectClosedSourceSchema(file, ['contentKind', 'expectedByteLength', 'expectedSha256', 'kind']);
    expect(file.properties).toMatchObject({
      kind: { type: 'string', enum: ['NEW_FILE'] },
      contentKind: { type: 'string', enum: ['VIDEO', 'PDF'] },
      expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
      expectedByteLength: {
        type: 'integer',
        minimum: 1,
        maximum: 268435456,
        description: expect.stringMatching(/PDF.*25 MiB/),
      },
    });
    const text = resolveSourceSchemaReference(components, textRef);
    expectClosedSourceSchema(text, ['kind', 'markdown']);
    expect(text.properties).toMatchObject({
      kind: { type: 'string', enum: ['NEW_TEXT'] },
      markdown: {
        type: 'string',
        minLength: 1,
        maxLength: 16384,
        description: expect.stringMatching(/16,384 UTF-8 bytes/),
      },
    });
  });

  it('documents Retry-After for Media unavailability and only busy upload conflicts', async () => {
    const document = await request(app.getHttpServer()).get('/api/v1/docs-json').expect(200);
    const paths = document.body.paths as Record<string, Record<string, OpenApiOperation>>;
    const listPath = '/api/v1/courses/{courseId}/revisions/{revisionId}/media-sources';
    const list = paths[listPath]?.get?.responses;
    const upload = paths[`${listPath}/{stableLessonId}/content`]?.put?.responses;
    const noStore = { schema: { type: 'string', example: 'no-store' } };
    const retryAfter = { required: false, schema: { type: 'string', example: '30' } };
    const unavailableRetryAfter = {
      ...retryAfter,
      description: expect.stringMatching(/\bonly for MEDIA_SOURCE_UNAVAILABLE\b/iu),
    };
    const problem = { schema: { $ref: '#/components/schemas/ProblemDetailsDto' } };
    for (const responses of [list, upload]) {
      expect(responses?.['200']?.headers?.['Cache-Control']).toEqual(noStore);
      for (const status of ['409', '503']) {
        expect(responses?.[status]?.headers?.['Cache-Control']).toEqual(noStore);
        expect(responses?.[status]?.content?.['application/problem+json']).toEqual(problem);
      }
    }
    expect({
      listConflict: list?.['409']?.headers?.['Retry-After'],
      uploadConflict: upload?.['409']?.headers?.['Retry-After'],
      listUnavailable: list?.['503']?.headers?.['Retry-After'],
      uploadUnavailable: upload?.['503']?.headers?.['Retry-After'],
    }).toEqual({
      listConflict: undefined,
      uploadConflict: {
        ...retryAfter,
        description: expect.stringMatching(/\bonly for MEDIA_SOURCE_BUSY\b/iu),
      },
      listUnavailable: unavailableRetryAfter,
      uploadUnavailable: unavailableRetryAfter,
    });
  });

  it('L2 through L4 publish an accepted MINOR and R2 restores its immediate source', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const published = await createPublishedInitial(app, instructor, moderator);
    const requested = await requestLaterRevision(app, instructor, published);
    const revisionId = readRevisionId(requested);

    await request(app.getHttpServer())
      .post(`/api/v1/courses/${published.courseId}/revisions/${revisionId}/submit`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({})
      .expect(200)
      .expect(({ body }) => {
        expect(Object.keys(body.data).sort()).toEqual([
          'courseId',
          'courseVersion',
          'lifecycle',
          'resolvedClassification',
          'reviewedAt',
          'revisionId',
          'submittedAt',
        ]);
        expect(body.data.lifecycle).toBe('SUBMITTED');
      });
    await request(app.getHttpServer())
      .post(`/api/v1/moderation/courses/${published.courseId}/revisions/${revisionId}/review`)
      .set('Origin', ORIGIN)
      .set('Cookie', moderator.cookie)
      .set('X-CSRF-Token', moderator.csrfToken)
      .send({ decision: 'ACCEPT', resolvedClassification: 'MINOR', reason: null })
      .expect(200)
      .expect(({ body }) => {
        expect(Object.keys(body.data).sort()).toEqual([
          'courseId',
          'courseVersion',
          'lifecycle',
          'resolvedClassification',
          'reviewedAt',
          'revisionId',
          'submittedAt',
        ]);
        expect(body.data.lifecycle).toBe('ACCEPTED');
        expect(body.data.resolvedClassification).toBe('MINOR');
      });

    const publication = await request(app.getHttpServer())
      .post(`/api/v1/moderation/courses/${published.courseId}/revisions/${revisionId}/publish`)
      .set('Origin', ORIGIN)
      .set('Cookie', moderator.cookie)
      .set('X-CSRF-Token', moderator.csrfToken)
      .send({ expectedCourseVersion: published.courseVersion })
      .expect(200);
    expect(publication.body.data).toEqual({
      courseId: published.courseId,
      publishedRevisionId: revisionId,
      courseVersion: published.courseVersion + 1,
      publishedAt: expect.any(String),
    });
    expect(Number.isNaN(Date.parse(publication.body.data.publishedAt))).toBe(false);

    const rollback = await request(app.getHttpServer())
      .post(
        `/api/v1/moderation/courses/${published.courseId}/minor-corrections/${revisionId}/rollback`,
      )
      .set('Origin', ORIGIN)
      .set('Cookie', moderator.cookie)
      .set('X-CSRF-Token', moderator.csrfToken)
      .send({
        expectedCourseVersion: published.courseVersion + 1,
        reason: 'Private rollback rationale',
      })
      .expect(200);
    expect(rollback.body.data).toEqual({
      courseId: published.courseId,
      restoredRevisionId: published.publishedRevisionId,
      courseVersion: published.courseVersion + 2,
      rolledBackAt: expect.any(String),
    });
    expect(rollback.body.data).not.toHaveProperty('reason');
    expect(Number.isNaN(Date.parse(rollback.body.data.rolledBackAt))).toBe(false);
    const historyRows = await observer.query(
      `SELECT published_revision_id, previous_published_revision_id, transition_kind,
              rollback_source_revision_id, transition_reason, course_version
       FROM "${plan.schemaName}".catalog_course_publication_history
       WHERE course_id = $1 ORDER BY course_version`,
      [published.courseId],
    );
    expect(historyRows).toEqual([
      {
        published_revision_id: published.publishedRevisionId,
        previous_published_revision_id: null,
        transition_kind: 'FIRST_PUBLICATION',
        rollback_source_revision_id: null,
        transition_reason: null,
        course_version: published.courseVersion,
      },
      {
        published_revision_id: revisionId,
        previous_published_revision_id: published.publishedRevisionId,
        transition_kind: 'LATER_PUBLICATION',
        rollback_source_revision_id: null,
        transition_reason: null,
        course_version: published.courseVersion + 1,
      },
      {
        published_revision_id: published.publishedRevisionId,
        previous_published_revision_id: revisionId,
        transition_kind: 'ROLLBACK',
        rollback_source_revision_id: revisionId,
        transition_reason: 'Private rollback rationale',
        course_version: published.courseVersion + 2,
      },
    ]);

    const beforeOversize = await observer.query(
      `SELECT COUNT(*)::integer AS count
       FROM "${plan.schemaName}".catalog_course_publication_history WHERE course_id = $1`,
      [published.courseId],
    );
    const oversizeReason = await request(app.getHttpServer())
      .post(
        `/api/v1/moderation/courses/${published.courseId}/minor-corrections/${revisionId}/rollback`,
      )
      .set('Origin', ORIGIN)
      .set('Cookie', moderator.cookie)
      .set('X-CSRF-Token', moderator.csrfToken)
      .send({ expectedCourseVersion: published.courseVersion + 2, reason: 'x'.repeat(5001) })
      .expect(400);
    expect(oversizeReason.body.code).toBe('validation_error');
    expect(
      await observer.query(
        `SELECT COUNT(*)::integer AS count
         FROM "${plan.schemaName}".catalog_course_publication_history WHERE course_id = $1`,
        [published.courseId],
      ),
    ).toEqual(beforeOversize);
  });

  it('DB guard rejects forged SUBMITTED acceptance bindings and all post-ACCEPT kind transitions', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const published = await createPublishedInitial(app, instructor, moderator);
    const foreign = await createPublishedInitial(app, instructor, moderator);
    const revisionId = readRevisionId(await requestLaterRevision(app, instructor, published));
    await request(app.getHttpServer())
      .post(`/api/v1/courses/${published.courseId}/revisions/${revisionId}/submit`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({})
      .expect(200);
    const before = await observer.query(
      `SELECT kind, lifecycle, resolved_classification, reviewed_source_revision_id, reviewed_course_version
       FROM "${plan.schemaName}".catalog_course_revisions WHERE id = $1`,
      [revisionId],
    );
    const forged: ReadonlyArray<{
      readonly query: string;
      readonly parameters: unknown[];
    }> = [
      {
        query: `UPDATE "${plan.schemaName}".catalog_course_revisions
       SET kind = 'MINOR', lifecycle = 'ACCEPTED', resolved_classification = 'MINOR',
           reviewed_source_revision_id = NULL, reviewed_course_version = $2 WHERE id = $1`,
        parameters: [revisionId, published.courseVersion],
      },
      {
        query: `UPDATE "${plan.schemaName}".catalog_course_revisions
       SET kind = 'MINOR', lifecycle = 'ACCEPTED', resolved_classification = 'MINOR',
           reviewed_source_revision_id = $3, reviewed_course_version = $2 WHERE id = $1`,
        parameters: [revisionId, published.courseVersion, foreign.publishedRevisionId],
      },
      {
        query: `UPDATE "${plan.schemaName}".catalog_course_revisions
       SET kind = 'MINOR', lifecycle = 'ACCEPTED', resolved_classification = 'MINOR',
           reviewed_source_revision_id = $3, reviewed_course_version = $2 + 1 WHERE id = $1`,
        parameters: [revisionId, published.courseVersion, published.publishedRevisionId],
      },
    ];
    for (const { query, parameters } of forged) {
      await expect(observer.query(query, parameters)).rejects.toMatchObject({ code: 'P0001' });
    }
    expect(
      await observer.query(
        `SELECT kind, lifecycle, resolved_classification, reviewed_source_revision_id, reviewed_course_version
         FROM "${plan.schemaName}".catalog_course_revisions WHERE id = $1`,
        [revisionId],
      ),
    ).toEqual(before);

    await request(app.getHttpServer())
      .post(`/api/v1/moderation/courses/${published.courseId}/revisions/${revisionId}/review`)
      .set('Origin', ORIGIN)
      .set('Cookie', moderator.cookie)
      .set('X-CSRF-Token', moderator.csrfToken)
      .send({ decision: 'ACCEPT', resolvedClassification: 'MINOR', reason: null })
      .expect(200);
    const accepted = await observer.query(
      `SELECT kind, lifecycle, resolved_classification, reviewed_source_revision_id, reviewed_course_version
       FROM "${plan.schemaName}".catalog_course_revisions WHERE id = $1`,
      [revisionId],
    );
    for (const kind of ['PENDING_LATER', 'ADDITIVE', 'SUBSTANTIAL']) {
      await expect(
        observer.query(
          `UPDATE "${plan.schemaName}".catalog_course_revisions SET kind = $2 WHERE id = $1`,
          [revisionId, kind],
        ),
      ).rejects.toMatchObject({ code: 'P0001' });
    }
    expect(
      await observer.query(
        `SELECT kind, lifecycle, resolved_classification, reviewed_source_revision_id, reviewed_course_version
         FROM "${plan.schemaName}".catalog_course_revisions WHERE id = $1`,
        [revisionId],
      ),
    ).toEqual(accepted);
  });

  it('L1 retains an explicit same-course stable lesson identity through reorder and seals membership', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const published = await createPublishedInitial(app, instructor, moderator);
    const sourceLessonRows = await observer.query(
      `SELECT stable_lesson_id FROM "${plan.schemaName}".catalog_course_revision_lessons
       WHERE course_revision_id = $1`,
      [published.publishedRevisionId],
    );
    const stableLessonId = sourceLessonRows[0]?.stable_lesson_id;
    if (typeof stableLessonId !== 'string')
      throw new Error('Expected source stable lesson identity.');

    const response = await requestLaterRevisionWithLessons(app, instructor, published, [
      { title: 'New first lesson', order: 0, contentProvenanceId: null },
      { title: 'Retained reordered lesson', order: 1, contentProvenanceId: null, stableLessonId },
    ]);
    const revisionId = readRevisionId(response);
    const copied = await observer.query(
      `SELECT stable_lesson_id, lesson_order FROM "${plan.schemaName}".catalog_course_revision_lessons
       WHERE course_revision_id = $1 ORDER BY lesson_order`,
      [revisionId],
    );
    expect(copied).toEqual([
      { stable_lesson_id: expect.any(String), lesson_order: 0 },
      { stable_lesson_id: stableLessonId, lesson_order: 1 },
    ]);
    await expect(
      observer.query(
        `INSERT INTO "${plan.schemaName}".catalog_course_revision_lessons
         (course_revision_id, stable_lesson_id, title, lesson_order, content_provenance_id)
         VALUES ($1, gen_random_uuid(), 'Illegal late lesson', 2, NULL)`,
        [revisionId],
      ),
    ).rejects.toMatchObject({ code: 'P0001' });
  });

  it('L1 allocates fresh omitted identities and rejects unknown or foreign supplied identities without a partial revision', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const published = await createPublishedInitial(app, instructor, moderator);
    const foreign = await createPublishedInitial(app, instructor, moderator);
    const foreignRows = await observer.query(
      `SELECT stable_lesson_id FROM "${plan.schemaName}".catalog_course_revision_lessons
       WHERE course_revision_id = $1`,
      [foreign.publishedRevisionId],
    );
    const foreignStableLessonId = foreignRows[0]?.stable_lesson_id;
    if (typeof foreignStableLessonId !== 'string')
      throw new Error('Expected foreign stable lesson identity.');

    const fresh = await requestLaterRevisionWithLessons(app, instructor, published, [
      { title: 'First fresh lesson', order: 0, contentProvenanceId: null },
      { title: 'Second fresh lesson', order: 1, contentProvenanceId: null },
    ]);
    const freshRevisionId = readRevisionId(fresh);
    const freshRows = await observer.query(
      `SELECT stable_lesson_id FROM "${plan.schemaName}".catalog_course_revision_lessons
       WHERE course_revision_id = $1 ORDER BY lesson_order`,
      [freshRevisionId],
    );
    expect(freshRows).toEqual([
      { stable_lesson_id: expect.any(String) },
      { stable_lesson_id: expect.any(String) },
    ]);
    expect(freshRows[0]?.stable_lesson_id).not.toBe(freshRows[1]?.stable_lesson_id);

    const before = await countCourseRevisions(observer, plan, published.courseId);
    for (const stableLessonId of [foreignStableLessonId, '00000000-0000-4000-8000-000000000000']) {
      const response = await request(app.getHttpServer())
        .post(`/api/v1/courses/${published.courseId}/revisions`)
        .set('Origin', ORIGIN)
        .set('Cookie', instructor.cookie)
        .set('X-CSRF-Token', instructor.csrfToken)
        .send({
          basePublishedRevisionId: published.publishedRevisionId,
          title: 'Invalid retained identity',
          description: null,
          price: { amount: 0, currency: 'USD' },
          lessons: [
            {
              stableLessonId,
              title: 'Invalid retained lesson',
              order: 0,
              contentProvenanceId: null,
            },
          ],
        })
        .expect(409);
      expect(response.body.code).toBe('STALE_SOURCE');
    }
    expect(await countCourseRevisions(observer, plan, published.courseId)).toBe(before);
  });

  it('defaults omitted ACCEPT classification to SUBSTANTIAL while retaining RETURN and rejecting null stable identity', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const published = await createPublishedInitial(app, instructor, moderator);
    const rejectedNull = await request(app.getHttpServer())
      .post(`/api/v1/courses/${published.courseId}/revisions`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({
        basePublishedRevisionId: published.publishedRevisionId,
        title: 'Null identity must not mean omission',
        description: null,
        price: { amount: 0, currency: 'USD' },
        lessons: [
          {
            stableLessonId: null,
            title: 'Invalid null identity',
            order: 0,
            contentProvenanceId: null,
          },
        ],
      })
      .expect(400);
    expect(rejectedNull.body.code).toBe('validation_error');

    const acceptedId = readRevisionId(await requestLaterRevision(app, instructor, published));
    await request(app.getHttpServer())
      .post(`/api/v1/courses/${published.courseId}/revisions/${acceptedId}/submit`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({})
      .expect(200);
    const defaulted = await request(app.getHttpServer())
      .post(`/api/v1/moderation/courses/${published.courseId}/revisions/${acceptedId}/review`)
      .set('Origin', ORIGIN)
      .set('Cookie', moderator.cookie)
      .set('X-CSRF-Token', moderator.csrfToken)
      .send({ decision: 'ACCEPT', reason: null })
      .expect(200);
    expect(defaulted.body.data).toMatchObject({
      lifecycle: 'ACCEPTED',
      resolvedClassification: 'SUBSTANTIAL',
    });
    expect(
      await observer.query(
        `SELECT kind, resolved_classification FROM "${plan.schemaName}".catalog_course_revisions WHERE id = $1`,
        [acceptedId],
      ),
    ).toEqual([{ kind: 'SUBSTANTIAL', resolved_classification: 'SUBSTANTIAL' }]);

    const returnedId = readRevisionId(await requestLaterRevision(app, instructor, published));
    await request(app.getHttpServer())
      .post(`/api/v1/courses/${published.courseId}/revisions/${returnedId}/submit`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({})
      .expect(200);
    const returned = await request(app.getHttpServer())
      .post(`/api/v1/moderation/courses/${published.courseId}/revisions/${returnedId}/review`)
      .set('Origin', ORIGIN)
      .set('Cookie', moderator.cookie)
      .set('X-CSRF-Token', moderator.csrfToken)
      .send({ decision: 'RETURN', reason: 'Needs ordinary correction' })
      .expect(200);
    expect(returned.body.data).toMatchObject({
      lifecycle: 'RETURNED',
      resolvedClassification: null,
    });
  });

  it('application reviewLater normalizes nullable ACCEPT classification to the persisted SUBSTANTIAL default', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const published = await createPublishedInitial(app, instructor, moderator);
    const revisionId = readRevisionId(await requestLaterRevision(app, instructor, published));
    await request(app.getHttpServer())
      .post(`/api/v1/courses/${published.courseId}/revisions/${revisionId}/submit`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({})
      .expect(200);

    const reviewed = await app.get(CatalogAuthoringService).reviewLater({
      actorId: moderator.userId,
      courseId: published.courseId,
      revisionId,
      decision: 'ACCEPT',
      resolvedClassification: null,
      reason: null,
    });
    expect(reviewed).toMatchObject({
      kind: 'reviewed',
      revision: { lifecycle: 'ACCEPTED', resolvedClassification: 'SUBSTANTIAL' },
    });
    expect(
      await observer.query(
        `SELECT kind, resolved_classification FROM "${plan.schemaName}".catalog_course_revisions WHERE id = $1`,
        [revisionId],
      ),
    ).toEqual([{ kind: 'SUBSTANTIAL', resolved_classification: 'SUBSTANTIAL' }]);
  });

  it('validates PostgreSQL-unrepresentable L1 and R2 text before persistence while accepting null, omission and newlines', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const published = await createPublishedInitial(app, instructor, moderator);
    const beforeL1 = await countCourseRevisions(observer, plan, published.courseId);
    const invalidL1 = await request(app.getHttpServer())
      .post(`/api/v1/courses/${published.courseId}/revisions`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({
        basePublishedRevisionId: published.publishedRevisionId,
        title: 'Rejected NUL text',
        description: 'not postgres-safe\u0000text',
        price: { amount: 0, currency: 'USD' },
        lessons: [{ title: 'Lesson', order: 0, contentProvenanceId: null }],
      })
      .expect(400);
    expect(invalidL1.body.code).toBe('validation_error');
    expect(await countCourseRevisions(observer, plan, published.courseId)).toBe(beforeL1);

    const validLater = await request(app.getHttpServer())
      .post(`/api/v1/courses/${published.courseId}/revisions`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({
        basePublishedRevisionId: published.publishedRevisionId,
        title: 'Newline is valid',
        description: 'first line\nsecond line',
        price: { amount: 0, currency: 'USD' },
        lessons: [{ title: 'Lesson', order: 0, contentProvenanceId: null }],
      })
      .expect(201);
    const revisionId = readRevisionId(validLater);
    await submitAndAcceptMinor(app, instructor, moderator, published.courseId, revisionId);
    const publication = await publishLater(
      app,
      moderator,
      published.courseId,
      revisionId,
      published.courseVersion,
    );
    const publishedVersion = readCourseVersion(publication);
    const beforeR2 = await observer.query(
      `SELECT current_published_revision_id, course_version FROM "${plan.schemaName}".catalog_courses WHERE id = $1`,
      [published.courseId],
    );
    const invalidR2 = await request(app.getHttpServer())
      .post(
        `/api/v1/moderation/courses/${published.courseId}/minor-corrections/${revisionId}/rollback`,
      )
      .set('Origin', ORIGIN)
      .set('Cookie', moderator.cookie)
      .set('X-CSRF-Token', moderator.csrfToken)
      .send({ expectedCourseVersion: publishedVersion, reason: 'not postgres-safe\u0000text' })
      .expect(400);
    expect(invalidR2.body.code).toBe('validation_error');
    expect(
      await observer.query(
        `SELECT current_published_revision_id, course_version FROM "${plan.schemaName}".catalog_courses WHERE id = $1`,
        [published.courseId],
      ),
    ).toEqual(beforeR2);
    await request(app.getHttpServer())
      .post(
        `/api/v1/moderation/courses/${published.courseId}/minor-corrections/${revisionId}/rollback`,
      )
      .set('Origin', ORIGIN)
      .set('Cookie', moderator.cookie)
      .set('X-CSRF-Token', moderator.csrfToken)
      .send({ expectedCourseVersion: publishedVersion, reason: 'first line\nsecond line' })
      .expect(200);
  });

  it('L2 rejects P4 version drift without changing the later draft', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const published = await createPublishedInitial(app, instructor, moderator);
    const revisionId = readRevisionId(await requestLaterRevision(app, instructor, published));

    await changeVisibility(app, moderator, published.courseId, published.courseVersion, 'UNLIST');
    const staleSubmit = await request(app.getHttpServer())
      .post(`/api/v1/courses/${published.courseId}/revisions/${revisionId}/submit`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({})
      .expect(409);
    expect(staleSubmit.body.code).toBe('STALE_COURSE_VERSION');
    const rows = await observer.query(
      `SELECT lifecycle, submitted_at, reviewed_at, kind
       FROM "${plan.schemaName}".catalog_course_revisions WHERE id = $1`,
      [revisionId],
    );
    expect(rows).toEqual([
      { lifecycle: 'DRAFT', submitted_at: null, reviewed_at: null, kind: 'PENDING_LATER' },
    ]);
  });

  it('L3 rejects an owner acting as moderator without changing the submitted later revision', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const published = await createPublishedInitial(app, instructor, moderator);
    const revisionId = readRevisionId(await requestLaterRevision(app, instructor, published));
    await request(app.getHttpServer())
      .post(`/api/v1/courses/${published.courseId}/revisions/${revisionId}/submit`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({})
      .expect(200);
    await observer.query(
      `UPDATE "${plan.schemaName}".identity_access_capabilities
       SET active = false WHERE user_id = $1 AND capability = 'instructor'`,
      [instructor.userId],
    );
    await grantCapability(observer, plan, instructor.userId, 'content_moderator');
    const ownerModerator = { ...instructor, csrfToken: await activeCsrf(app, instructor.cookie) };
    const beforeRevision = await observer.query(
      `SELECT lifecycle, reviewed_at, review_reason, resolved_classification,
              reviewed_source_revision_id, reviewed_course_version
       FROM "${plan.schemaName}".catalog_course_revisions WHERE id = $1`,
      [revisionId],
    );
    const beforeCourse = await observer.query(
      `SELECT current_published_revision_id, course_version FROM "${plan.schemaName}".catalog_courses WHERE id = $1`,
      [published.courseId],
    );
    const beforeHistory = await observer.query(
      `SELECT COUNT(*)::integer AS count FROM "${plan.schemaName}".catalog_course_publication_history WHERE course_id = $1`,
      [published.courseId],
    );
    const denied = await request(app.getHttpServer())
      .post(`/api/v1/moderation/courses/${published.courseId}/revisions/${revisionId}/review`)
      .set('Origin', ORIGIN)
      .set('Cookie', ownerModerator.cookie)
      .set('X-CSRF-Token', ownerModerator.csrfToken)
      .send({ decision: 'ACCEPT', resolvedClassification: 'MINOR', reason: null })
      .expect(403);
    expect(denied.body.code).toBe('catalog_self_review_forbidden');
    expect(
      await observer.query(
        `SELECT lifecycle, reviewed_at, review_reason, resolved_classification,
                reviewed_source_revision_id, reviewed_course_version
         FROM "${plan.schemaName}".catalog_course_revisions WHERE id = $1`,
        [revisionId],
      ),
    ).toEqual(beforeRevision);
    expect(
      await observer.query(
        `SELECT current_published_revision_id, course_version FROM "${plan.schemaName}".catalog_courses WHERE id = $1`,
        [published.courseId],
      ),
    ).toEqual(beforeCourse);
    expect(
      await observer.query(
        `SELECT COUNT(*)::integer AS count FROM "${plan.schemaName}".catalog_course_publication_history WHERE course_id = $1`,
        [published.courseId],
      ),
    ).toEqual(beforeHistory);

    await request(app.getHttpServer())
      .post(`/api/v1/moderation/courses/${published.courseId}/revisions/${revisionId}/review`)
      .set('Origin', ORIGIN)
      .set('Cookie', moderator.cookie)
      .set('X-CSRF-Token', moderator.csrfToken)
      .send({ decision: 'ACCEPT', resolvedClassification: 'MINOR', reason: null })
      .expect(200);
  });

  it('L4 and R2 reject self, revoked and wrong-source actors without moving the selection', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const published = await createPublishedInitial(app, instructor, moderator);
    const revisionId = readRevisionId(await requestLaterRevision(app, instructor, published));
    await submitAndAcceptMinor(app, instructor, moderator, published.courseId, revisionId);

    await observer.query(
      `UPDATE "${plan.schemaName}".identity_access_capabilities
       SET active = false WHERE user_id = $1 AND capability = 'instructor'`,
      [instructor.userId],
    );
    await grantCapability(observer, plan, instructor.userId, 'content_moderator');
    const ownerModerator = { ...instructor, csrfToken: await activeCsrf(app, instructor.cookie) };
    const beforePublish = await observer.query(
      `SELECT current_published_revision_id, course_version FROM "${plan.schemaName}".catalog_courses WHERE id = $1`,
      [published.courseId],
    );
    const selfPublish = await dispatchLaterPublication(
      app,
      ownerModerator,
      published.courseId,
      revisionId,
      published.courseVersion,
    ).expect(403);
    expect(selfPublish.body.code).toBe('catalog_self_review_forbidden');
    expect(
      await observer.query(
        `SELECT current_published_revision_id, course_version FROM "${plan.schemaName}".catalog_courses WHERE id = $1`,
        [published.courseId],
      ),
    ).toEqual(beforePublish);

    const publication = await publishLater(
      app,
      moderator,
      published.courseId,
      revisionId,
      published.courseVersion,
    );
    const publishedVersion = readCourseVersion(publication);
    const wrongSource = await request(app.getHttpServer())
      .post(
        `/api/v1/moderation/courses/${published.courseId}/minor-corrections/${published.publishedRevisionId}/rollback`,
      )
      .set('Origin', ORIGIN)
      .set('Cookie', moderator.cookie)
      .set('X-CSRF-Token', moderator.csrfToken)
      .send({ expectedCourseVersion: publishedVersion, reason: null })
      .expect(409);
    expect(wrongSource.body.code).toBe('ROLLBACK_SOURCE_MISMATCH');

    await observer.query(
      `UPDATE "${plan.schemaName}".identity_access_capabilities
       SET active = false WHERE user_id = $1 AND capability = 'content_moderator'`,
      [moderator.userId],
    );
    const revokedModerator = { ...moderator, csrfToken: await activeCsrf(app, moderator.cookie) };
    const beforeRevokedRollback = await observer.query(
      `SELECT current_published_revision_id, course_version FROM "${plan.schemaName}".catalog_courses WHERE id = $1`,
      [published.courseId],
    );
    const revokedRollback = await request(app.getHttpServer())
      .post(
        `/api/v1/moderation/courses/${published.courseId}/minor-corrections/${revisionId}/rollback`,
      )
      .set('Origin', ORIGIN)
      .set('Cookie', revokedModerator.cookie)
      .set('X-CSRF-Token', revokedModerator.csrfToken)
      .send({ expectedCourseVersion: publishedVersion, reason: null })
      .expect(403);
    expect(revokedRollback.body.code).toBe('catalog_moderator_required');
    expect(
      await observer.query(
        `SELECT current_published_revision_id, course_version FROM "${plan.schemaName}".catalog_courses WHERE id = $1`,
        [published.courseId],
      ),
    ).toEqual(beforeRevokedRollback);
  });

  it('documents the later request, publication and rollback request boundaries', async () => {
    const document = await request(app.getHttpServer()).get('/api/v1/docs-json').expect(200);
    const paths = document.body.paths as Record<string, Record<string, OpenApiOperation>>;
    const later = paths['/api/v1/courses/{courseId}/revisions']?.post;
    const publish =
      paths['/api/v1/moderation/courses/{courseId}/revisions/{revisionId}/publish']?.post;
    const review =
      paths['/api/v1/moderation/courses/{courseId}/revisions/{revisionId}/review']?.post;
    const rollback =
      paths['/api/v1/moderation/courses/{courseId}/minor-corrections/{revisionId}/rollback']?.post;
    expect(later).toBeDefined();
    expect(publish).toBeDefined();
    expect(review).toBeDefined();
    expect(rollback).toBeDefined();
    expect(later?.responses?.['400']?.content?.['application/problem+json']).toBeDefined();
    expect(publish?.requestBody?.content?.['application/json']?.schema).toEqual({
      type: 'object',
      additionalProperties: false,
      required: ['expectedCourseVersion'],
      properties: {
        expectedCourseVersion: { type: 'integer', minimum: 0, maximum: 2147483647 },
      },
    });
    expect(rollback?.requestBody?.content?.['application/json']?.schema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['expectedCourseVersion'],
      properties: {
        expectedCourseVersion: { type: 'integer', minimum: 0, maximum: 2147483647 },
        reason: { type: 'string', nullable: true, maxLength: 5000 },
      },
    });
    const laterSchema = later?.requestBody?.content?.['application/json']?.schema;
    expect(laterSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['basePublishedRevisionId', 'title', 'price', 'lessons'],
      properties: {
        basePublishedRevisionId: { format: 'uuid' },
        lessons: {
          type: 'array',
          items: {
            properties: { stableLessonId: { format: 'uuid' } },
          },
        },
      },
    });
    const laterProperties = laterSchema?.properties;
    const lessonProperties = laterProperties?.lessons?.items?.properties;
    assertNulFreeOpenApiString(laterProperties?.title, false);
    assertNulFreeOpenApiString(laterProperties?.description, true);
    assertNulFreeOpenApiString(lessonProperties?.title, false);
    assertNulFreeOpenApiString(lessonProperties?.contentProvenanceId, true);
    assertNulFreeOpenApiString(
      review?.requestBody?.content?.['application/json']?.schema?.properties?.reason,
      true,
    );
    assertNulFreeOpenApiString(
      rollback?.requestBody?.content?.['application/json']?.schema?.properties?.reason,
      true,
    );
  });

  it('rejects foreign and stale later requests without adding a revision or moving the pointer', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const otherInstructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const published = await createPublishedInitial(app, instructor, moderator);
    const before = await countCourseRevisions(observer, plan, published.courseId);

    await request(app.getHttpServer())
      .post(`/api/v1/courses/${published.courseId}/revisions`)
      .set('Origin', ORIGIN)
      .set('Cookie', otherInstructor.cookie)
      .set('X-CSRF-Token', otherInstructor.csrfToken)
      .send({
        basePublishedRevisionId: published.publishedRevisionId,
        title: 'Foreign source',
        description: null,
        price: { amount: 0, currency: 'USD' },
        lessons: [{ title: 'Lesson', order: 0, contentProvenanceId: null }],
      })
      .expect(403);
    await request(app.getHttpServer())
      .post(`/api/v1/courses/${published.courseId}/revisions`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({
        basePublishedRevisionId: '00000000-0000-4000-8000-000000000000',
        title: 'Stale source',
        description: null,
        price: { amount: 0, currency: 'USD' },
        lessons: [{ title: 'Lesson', order: 0, contentProvenanceId: null }],
      })
      .expect(409);

    expect(await countCourseRevisions(observer, plan, published.courseId)).toBe(before);
    const courseRows = await observer.query(
      `SELECT current_published_revision_id, course_version
       FROM "${plan.schemaName}".catalog_courses WHERE id = $1`,
      [published.courseId],
    );
    expect(courseRows).toEqual([
      {
        current_published_revision_id: published.publishedRevisionId,
        course_version: published.courseVersion,
      },
    ]);
  });

  it('R1 returns the active same-lineage MINOR then the acquired revision after rollback', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const published = await createPublishedInitial(app, instructor, moderator);
    const requested = await requestLaterRevision(app, instructor, published);
    const minorRevisionId = readRevisionId(requested);
    await submitAndAcceptMinor(app, instructor, moderator, published.courseId, minorRevisionId);
    const laterPublication = await publishLater(
      app,
      moderator,
      published.courseId,
      minorRevisionId,
      published.courseVersion,
    );
    const resolver = new AcquiredRevisionMinorResolver(
      new TypeOrmEffectiveMinorRevisionRepository(observer),
    );

    await expect(
      resolver.resolve({
        acquiredRevisionId: published.publishedRevisionId,
        currentPublishedRevisionId: minorRevisionId,
      }),
    ).resolves.toEqual({ effectiveRevisionId: minorRevisionId, kind: 'MINOR' });

    await rollbackLater(
      app,
      moderator,
      published.courseId,
      minorRevisionId,
      readCourseVersion(laterPublication),
    );
    await expect(
      resolver.resolve({
        acquiredRevisionId: published.publishedRevisionId,
        currentPublishedRevisionId: published.publishedRevisionId,
      }),
    ).resolves.toEqual({
      effectiveRevisionId: published.publishedRevisionId,
      kind: 'INITIAL',
    });
  });

  it('R1 rejects an acquired revision from another published course while retaining the same-course control', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const courseA = await createPublishedInitial(app, instructor, moderator);
    const courseB = await createPublishedInitial(app, instructor, moderator);
    const resolver = new AcquiredRevisionMinorResolver(
      new TypeOrmEffectiveMinorRevisionRepository(observer),
    );

    await expect(
      resolver.resolve({
        currentPublishedRevisionId: courseA.publishedRevisionId,
        acquiredRevisionId: courseB.publishedRevisionId,
      }),
    ).rejects.toThrow('Acquired Catalog revision is unavailable.');
    await expect(
      resolver.resolve({
        currentPublishedRevisionId: courseA.publishedRevisionId,
        acquiredRevisionId: courseA.publishedRevisionId,
      }),
    ).resolves.toEqual({ effectiveRevisionId: courseA.publishedRevisionId, kind: 'INITIAL' });
  });

  it('R1 never upgrades a rolled-back MINOR to its sibling under the same root', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const published = await createPublishedInitial(app, instructor, moderator);
    const first = readRevisionId(await requestLaterRevision(app, instructor, published));
    await submitAndAcceptMinor(app, instructor, moderator, published.courseId, first);
    const firstPublication = await publishLater(
      app,
      moderator,
      published.courseId,
      first,
      published.courseVersion,
    );
    await rollbackLater(
      app,
      moderator,
      published.courseId,
      first,
      readCourseVersion(firstPublication),
    );
    const sibling = readRevisionId(await requestLaterRevision(app, instructor, published));
    await submitAndAcceptMinor(app, instructor, moderator, published.courseId, sibling);
    await publishLater(app, moderator, published.courseId, sibling, published.courseVersion + 2);
    const resolver = new AcquiredRevisionMinorResolver(
      new TypeOrmEffectiveMinorRevisionRepository(observer),
    );
    await expect(
      resolver.resolve({
        acquiredRevisionId: first,
        currentPublishedRevisionId: sibling,
      }),
    ).resolves.toEqual({ effectiveRevisionId: first, kind: 'MINOR' });
  });

  it('R1 retains the last eligible MINOR before an additive or substantial boundary', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const resolver = new AcquiredRevisionMinorResolver(
      new TypeOrmEffectiveMinorRevisionRepository(observer),
    );

    for (const boundaryKind of ['ADDITIVE', 'SUBSTANTIAL'] as const) {
      const initial = await createPublishedInitial(app, instructor, moderator);
      const firstMinor = readRevisionId(await requestLaterRevision(app, instructor, initial));
      await submitAndAccept(app, instructor, moderator, initial.courseId, firstMinor, 'MINOR');
      const firstMinorPublication = await publishLater(
        app,
        moderator,
        initial.courseId,
        firstMinor,
        initial.courseVersion,
      );
      const boundary = readRevisionId(
        await requestLaterRevision(app, instructor, {
          courseId: initial.courseId,
          courseVersion: readCourseVersion(firstMinorPublication),
          publishedRevisionId: firstMinor,
        }),
      );
      await submitAndAccept(app, instructor, moderator, initial.courseId, boundary, boundaryKind);
      const boundaryPublication = await publishLater(
        app,
        moderator,
        initial.courseId,
        boundary,
        readCourseVersion(firstMinorPublication),
      );

      await expect(
        resolver.resolve({
          acquiredRevisionId: initial.publishedRevisionId,
          currentPublishedRevisionId: boundary,
        }),
      ).resolves.toEqual({ effectiveRevisionId: firstMinor, kind: 'MINOR' });

      const secondMinor = readRevisionId(
        await requestLaterRevision(app, instructor, {
          courseId: initial.courseId,
          courseVersion: readCourseVersion(boundaryPublication),
          publishedRevisionId: boundary,
        }),
      );
      await submitAndAccept(app, instructor, moderator, initial.courseId, secondMinor, 'MINOR');
      await publishLater(
        app,
        moderator,
        initial.courseId,
        secondMinor,
        readCourseVersion(boundaryPublication),
      );

      await expect(
        resolver.resolve({
          acquiredRevisionId: initial.publishedRevisionId,
          currentPublishedRevisionId: secondMinor,
        }),
      ).resolves.toEqual({ effectiveRevisionId: firstMinor, kind: 'MINOR' });
      await expect(
        resolver.resolve({
          acquiredRevisionId: boundary,
          currentPublishedRevisionId: secondMinor,
        }),
      ).resolves.toEqual({ effectiveRevisionId: secondMinor, kind: 'MINOR' });
    }
  });

  it('L4 serializes distinct moderators behind an observed PostgreSQL Course lock', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const firstModerator = await createModerator(app, observer, plan);
    const secondModerator = await createModerator(app, observer, plan);
    const initial = await createPublishedInitial(app, instructor, firstModerator);
    const revisionId = readRevisionId(await requestLaterRevision(app, instructor, initial));
    await submitAndAccept(app, instructor, firstModerator, initial.courseId, revisionId, 'MINOR');
    let otherApplication: INestApplication | undefined;
    let locker: DataSource | undefined;
    let runner: QueryRunner | undefined;
    let first: Promise<Response> | undefined;
    let second: Promise<Response> | undefined;
    let transactionClosed = false;
    let bodyFailure: unknown;
    try {
      otherApplication = await createCatalogApplication();
      locker = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
      await locker.initialize();
      runner = locker.createQueryRunner();
      await runner.connect();
      await runner.startTransaction();
      const lockerPid = await databaseBackendPid(runner);
      await lockCourse(runner, plan.schemaName, initial.courseId);
      first = dispatchLaterPublication(
        app,
        firstModerator,
        initial.courseId,
        revisionId,
        initial.courseVersion,
      );
      void first.catch(() => undefined);
      await waitForCourseLockWaiters(observer, lockerPid, 1);
      second = dispatchLaterPublication(
        otherApplication,
        secondModerator,
        initial.courseId,
        revisionId,
        initial.courseVersion,
      );
      void second.catch(() => undefined);
      await waitForCourseLockWaiters(observer, lockerPid, 2);
      await runner.commitTransaction();
      transactionClosed = true;
      const responses = await Promise.all([first, second]);
      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      const final = await observer.query(
        `SELECT current_published_revision_id, course_version FROM "${plan.schemaName}".catalog_courses WHERE id = $1`,
        [initial.courseId],
      );
      expect(final).toEqual([
        { current_published_revision_id: revisionId, course_version: initial.courseVersion + 1 },
      ]);
    } catch (error) {
      bodyFailure = error;
      throw error;
    } finally {
      let cleanupFailure: unknown;
      const attemptCleanup = async (operation: () => Promise<void>): Promise<void> => {
        try {
          await operation();
        } catch (error) {
          if (cleanupFailure === undefined) cleanupFailure = error;
        }
      };
      if (runner?.isTransactionActive && !transactionClosed) {
        await attemptCleanup(async () => runner?.rollbackTransaction());
      }
      if (runner !== undefined && !runner.isReleased) {
        await attemptCleanup(async () => runner?.release());
      }
      if (locker?.isInitialized) await attemptCleanup(async () => locker?.destroy());
      await attemptCleanup(async () => {
        await Promise.allSettled([first, second].filter(isResponsePromise));
      });
      if (otherApplication !== undefined)
        await attemptCleanup(async () => otherApplication?.close());
      if (cleanupFailure !== undefined) {
        if (bodyFailure !== undefined) {
          throw new AggregateError(
            [bodyFailure, cleanupFailure],
            'Later-publication race body and cleanup both failed.',
            { cause: bodyFailure },
          );
        }
        throw cleanupFailure;
      }
    }
  });
});

async function createCatalogApplication(): Promise<INestApplication> {
  const application = await NestFactory.create(AppModule, { abortOnError: false, logger: false });
  configureApplication(application);
  await application.init();
  return application;
}

async function lockCourse(
  runner: QueryRunner,
  schemaName: string,
  courseId: string,
): Promise<void> {
  await runner.query(`SELECT id FROM "${schemaName}".catalog_courses WHERE id = $1 FOR UPDATE`, [
    courseId,
  ]);
}

async function databaseBackendPid(runner: QueryRunner): Promise<number> {
  const rows = await runner.query('SELECT pg_backend_pid() AS pid');
  const pid = rows[0]?.pid;
  if (typeof pid !== 'number') throw new Error('Expected PostgreSQL backend PID.');
  return pid;
}

async function waitForCourseLockWaiters(
  source: DataSource,
  lockerPid: number,
  required: number,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const rows = await source.query(
      `SELECT pid, query, wait_event_type, pg_blocking_pids(pid) AS blocking_pids
       FROM pg_stat_activity WHERE datname = current_database() AND pid <> $1`,
      [lockerPid],
    );
    const waiters = rows.filter(
      (row: PostgreSqlActivityRow) =>
        row.wait_event_type === 'Lock' &&
        typeof row.query === 'string' &&
        row.query.includes('catalog_courses') &&
        Array.isArray(row.blocking_pids) &&
        row.blocking_pids.length > 0,
    );
    if (waiters.length >= required) return;
    await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  throw new Error(`Expected ${required} observed Course lock waiters.`);
}

function isResponsePromise(value: Promise<Response> | undefined): value is Promise<Response> {
  return value !== undefined;
}

function assertNulFreeOpenApiString(schema: OpenApiSchema | undefined, nullable: boolean): void {
  expect(schema?.type).toBe('string');
  expect(schema?.nullable ?? false).toBe(nullable);
  expect(typeof schema?.pattern).toBe('string');
  const pattern = new RegExp(schema?.pattern ?? NUL_FREE_PATTERN);
  expect(pattern.test('first line\nsecond line')).toBe(true);
  expect(pattern.test('not postgres-safe\u0000text')).toBe(false);
}

function resolveSourceSchemaReference(
  components: Record<string, OpenApiSchema>,
  reference: string | undefined,
): OpenApiSchema {
  const name = /^#\/components\/schemas\/([A-Za-z0-9_.-]+)$/.exec(reference ?? '')?.[1];
  const schema = name === undefined ? undefined : components[name];
  if (schema === undefined)
    throw new Error('Expected a reference to a named local OpenAPI schema.');
  return schema;
}

function expectClosedSourceSchema(schema: OpenApiSchema, keys: readonly string[]): void {
  expect(schema.type).toBe('object');
  expect(schema.additionalProperties).toBe(false);
  expect([...(schema.required ?? [])].sort()).toEqual(keys);
  expect(Object.keys(schema.properties ?? {}).sort()).toEqual(keys);
}

function requestLaterMediaRevision(
  application: INestApplication,
  instructor: AuthenticatedActor,
  published: PublishedCourse,
  lessons: readonly object[],
): Test {
  return request(application.getHttpServer())
    .post(`/api/v1/courses/${published.courseId}/revisions`)
    .set('Origin', ORIGIN)
    .set('Cookie', instructor.cookie)
    .set('X-CSRF-Token', instructor.csrfToken)
    .send({
      basePublishedRevisionId: published.publishedRevisionId,
      title: 'Media supplier correction',
      description: null,
      price: { amount: 0, currency: 'USD' },
      lessons,
    });
}

function submitLaterMediaRevision(
  application: INestApplication,
  instructor: AuthenticatedActor,
  published: PublishedCourse,
  revisionId: string,
): Test {
  return request(application.getHttpServer())
    .post(`/api/v1/courses/${published.courseId}/revisions/${revisionId}/submit`)
    .set('Origin', ORIGIN)
    .set('Cookie', instructor.cookie)
    .set('X-CSRF-Token', instructor.csrfToken)
    .send({});
}

async function requestLaterRevision(
  application: INestApplication,
  instructor: AuthenticatedActor,
  published: PublishedCourse,
): Promise<Response> {
  return requestLaterRevisionWithLessons(application, instructor, published, [
    { title: 'Retained lesson', order: 0, contentProvenanceId: null },
  ]);
}

async function requestLaterRevisionWithLessons(
  application: INestApplication,
  instructor: AuthenticatedActor,
  published: PublishedCourse,
  lessons: readonly LaterLessonRequest[],
): Promise<Response> {
  return request(application.getHttpServer())
    .post(`/api/v1/courses/${published.courseId}/revisions`)
    .set('Origin', ORIGIN)
    .set('Cookie', instructor.cookie)
    .set('X-CSRF-Token', instructor.csrfToken)
    .send({
      basePublishedRevisionId: published.publishedRevisionId,
      title: 'Later correction',
      description: null,
      price: { amount: 0, currency: 'USD' },
      lessons,
    })
    .expect(201);
}

async function countCourseRevisions(
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
  courseId: string,
): Promise<number> {
  const rows = await source.query(
    `SELECT COUNT(*)::integer AS count
     FROM "${currentPlan.schemaName}".catalog_course_revisions WHERE course_id = $1`,
    [courseId],
  );
  const count = rows[0]?.count;
  if (typeof count !== 'number') throw new Error('Expected revision count.');
  return count;
}

function readRevisionId(response: Response): string {
  const revisionId = response.body.data?.revisionId;
  if (typeof revisionId !== 'string') throw new Error('Expected later revision identifier.');
  return revisionId;
}

async function submitAndAcceptMinor(
  application: INestApplication,
  instructor: AuthenticatedActor,
  moderator: AuthenticatedActor,
  courseId: string,
  revisionId: string,
): Promise<void> {
  return submitAndAccept(application, instructor, moderator, courseId, revisionId, 'MINOR');
}

async function submitAndAccept(
  application: INestApplication,
  instructor: AuthenticatedActor,
  moderator: AuthenticatedActor,
  courseId: string,
  revisionId: string,
  resolvedClassification: LaterRevisionClassification,
): Promise<void> {
  await request(application.getHttpServer())
    .post(`/api/v1/courses/${courseId}/revisions/${revisionId}/submit`)
    .set('Origin', ORIGIN)
    .set('Cookie', instructor.cookie)
    .set('X-CSRF-Token', instructor.csrfToken)
    .send({})
    .expect(200);
  await request(application.getHttpServer())
    .post(`/api/v1/moderation/courses/${courseId}/revisions/${revisionId}/review`)
    .set('Origin', ORIGIN)
    .set('Cookie', moderator.cookie)
    .set('X-CSRF-Token', moderator.csrfToken)
    .send({ decision: 'ACCEPT', resolvedClassification, reason: null })
    .expect(200);
}

async function publishLater(
  application: INestApplication,
  moderator: AuthenticatedActor,
  courseId: string,
  revisionId: string,
  expectedCourseVersion: number,
): Promise<Response> {
  return dispatchLaterPublication(
    application,
    moderator,
    courseId,
    revisionId,
    expectedCourseVersion,
  ).expect(200);
}

function dispatchLaterPublication(
  application: INestApplication,
  moderator: AuthenticatedActor,
  courseId: string,
  revisionId: string,
  expectedCourseVersion: number,
): Test {
  return request(application.getHttpServer())
    .post(`/api/v1/moderation/courses/${courseId}/revisions/${revisionId}/publish`)
    .set('Origin', ORIGIN)
    .set('Cookie', moderator.cookie)
    .set('X-CSRF-Token', moderator.csrfToken)
    .send({ expectedCourseVersion })
    .timeout({ deadline: REQUEST_DEADLINE_MS });
}

async function changeVisibility(
  application: INestApplication,
  moderator: AuthenticatedActor,
  courseId: string,
  expectedCourseVersion: number,
  action: 'UNLIST',
): Promise<Response> {
  return request(application.getHttpServer())
    .post(`/api/v1/moderation/courses/${courseId}/public-visibility`)
    .set('Origin', ORIGIN)
    .set('Cookie', moderator.cookie)
    .set('X-CSRF-Token', moderator.csrfToken)
    .send({ action, expectedCourseVersion })
    .expect(200);
}

async function rollbackLater(
  application: INestApplication,
  moderator: AuthenticatedActor,
  courseId: string,
  revisionId: string,
  expectedCourseVersion: number,
): Promise<Response> {
  return request(application.getHttpServer())
    .post(`/api/v1/moderation/courses/${courseId}/minor-corrections/${revisionId}/rollback`)
    .set('Origin', ORIGIN)
    .set('Cookie', moderator.cookie)
    .set('X-CSRF-Token', moderator.csrfToken)
    .send({ expectedCourseVersion, reason: null })
    .expect(200);
}

function readCourseVersion(response: Response): number {
  const courseVersion = response.body.data?.courseVersion;
  if (typeof courseVersion !== 'number') throw new Error('Expected course version.');
  return courseVersion;
}

async function createInstructor(
  application: INestApplication,
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
): Promise<AuthenticatedActor> {
  const actor = await createAuthenticatedUser(application, source, currentPlan);
  await grantCapability(source, currentPlan, actor.userId, 'instructor');
  return { ...actor, csrfToken: await activeCsrf(application, actor.cookie) };
}

async function createModerator(
  application: INestApplication,
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
): Promise<AuthenticatedActor> {
  const actor = await createAuthenticatedUser(application, source, currentPlan);
  await grantCapability(source, currentPlan, actor.userId, 'content_moderator');
  return { ...actor, csrfToken: await activeCsrf(application, actor.cookie) };
}

async function createAuthenticatedUser(
  application: INestApplication,
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
): Promise<AuthenticatedActor> {
  const email = `later-revision-${randomBytes(8).toString('hex')}@example.test`;
  const registration = await bootstrap(application);
  await request(application.getHttpServer())
    .post('/api/v1/auth/register')
    .set('Origin', ORIGIN)
    .set('Cookie', registration.cookie)
    .set('X-CSRF-Token', registration.csrfToken)
    .send({ email, password: PASSWORD })
    .expect(201);
  const loginBootstrap = await bootstrap(application);
  const login = await request(application.getHttpServer())
    .post('/api/v1/auth/login')
    .set('Origin', ORIGIN)
    .set('Cookie', loginBootstrap.cookie)
    .set('X-CSRF-Token', loginBootstrap.csrfToken)
    .send({ email, password: PASSWORD })
    .expect(200);
  const cookie = readCookie(login);
  const rows = await source.query(
    `SELECT id FROM "${currentPlan.schemaName}".identity_users WHERE normalized_email = $1`,
    [email],
  );
  const userId = rows[0]?.id;
  if (typeof userId !== 'string') throw new Error('Expected registered user.');
  return { cookie, csrfToken: await activeCsrf(application, cookie), userId };
}

async function grantCapability(
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
  userId: string,
  capability: CatalogCapability,
): Promise<void> {
  await source.query(
    `INSERT INTO "${currentPlan.schemaName}".identity_access_capabilities (user_id, capability, active)
     VALUES ($1, $2, true)`,
    [userId, capability],
  );
}

async function createPublishedInitial(
  application: INestApplication,
  instructor: AuthenticatedActor,
  moderator: AuthenticatedActor,
): Promise<PublishedCourse> {
  const response = await request(application.getHttpServer())
    .post('/api/v1/courses')
    .set('Origin', ORIGIN)
    .set('Cookie', instructor.cookie)
    .set('X-CSRF-Token', instructor.csrfToken)
    .send({
      title: 'Published source',
      description: null,
      price: { amount: 0, currency: 'USD' },
      lessons: [{ title: 'Retained lesson', order: 0, contentProvenanceId: null }],
    })
    .expect(201);
  const draft = response.body.data as InitialCourse;
  await request(application.getHttpServer())
    .post(`/api/v1/courses/${draft.courseId}/revisions/${draft.currentInitialCandidateId}/submit`)
    .set('Origin', ORIGIN)
    .set('Cookie', instructor.cookie)
    .set('X-CSRF-Token', instructor.csrfToken)
    .send({})
    .expect(200);
  await request(application.getHttpServer())
    .post(
      `/api/v1/moderation/courses/${draft.courseId}/revisions/${draft.currentInitialCandidateId}/review`,
    )
    .set('Origin', ORIGIN)
    .set('Cookie', moderator.cookie)
    .set('X-CSRF-Token', moderator.csrfToken)
    .send({ decision: 'ACCEPT' })
    .expect(200);
  const published = await request(application.getHttpServer())
    .post(
      `/api/v1/moderation/courses/${draft.courseId}/revisions/${draft.currentInitialCandidateId}/publish`,
    )
    .set('Origin', ORIGIN)
    .set('Cookie', moderator.cookie)
    .set('X-CSRF-Token', moderator.csrfToken)
    .send({ expectedCourseVersion: draft.courseVersion })
    .expect(200);
  const data = published.body.data;
  if (
    typeof data?.courseId !== 'string' ||
    typeof data?.courseVersion !== 'number' ||
    typeof data?.publishedRevisionId !== 'string'
  ) {
    throw new Error('Expected initial publication identifiers.');
  }
  return {
    courseId: data.courseId,
    courseVersion: data.courseVersion,
    publishedRevisionId: data.publishedRevisionId,
  };
}

async function bootstrap(
  application: INestApplication,
): Promise<{ cookie: string; csrfToken: string }> {
  const response = await request(application.getHttpServer())
    .get('/api/v1/auth/csrf')
    .set('Origin', ORIGIN)
    .expect(200);
  return { cookie: readCookie(response), csrfToken: readCsrfToken(response) };
}

async function activeCsrf(application: INestApplication, cookie: string): Promise<string> {
  const response = await request(application.getHttpServer())
    .get('/api/v1/auth/csrf')
    .set('Origin', ORIGIN)
    .set('Cookie', cookie)
    .expect(200);
  return readCsrfToken(response);
}

function readCookie(response: Response): string {
  const setCookie = response.headers['set-cookie'];
  const first = Array.isArray(setCookie) ? setCookie[0] : undefined;
  if (typeof first !== 'string') throw new Error('Expected session cookie.');
  const cookie = first.split(';')[0];
  if (cookie === undefined) throw new Error('Expected session cookie value.');
  return cookie;
}

function readCsrfToken(response: Response): string {
  const token = response.body.data?.csrfToken;
  if (typeof token !== 'string') throw new Error('Expected CSRF token.');
  return token;
}

async function loopbackPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('Expected loopback address.'));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error === undefined) resolvePort(port);
        else reject(error);
      });
    });
  });
}

function applyEnvironment(plan: IsolatedPostgresPlan): void {
  process.env.NODE_ENV = 'test';
  process.env.CORS_ALLOWED_ORIGINS = ORIGIN;
  process.env.IDENTITY_THROTTLE_HMAC_SECRET = randomBytes(32).toString('base64url');
  process.env.DATABASE_HOST = plan.environment.IDENTITY_TEST_POSTGRES_HOST;
  process.env.DATABASE_PORT = plan.environment.IDENTITY_TEST_POSTGRES_PORT;
  process.env.DATABASE_USERNAME = plan.environment.IDENTITY_TEST_DATABASE_USER;
  process.env.DATABASE_PASSWORD = plan.environment.IDENTITY_TEST_DATABASE_PASSWORD;
  process.env.DATABASE_NAME = plan.databaseName;
  process.env.DATABASE_SCHEMA = plan.schemaName;
}
