import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import type { OpenAPIObject } from '@nestjs/swagger';
import request from 'supertest';

import { AppModule } from '../../src/app.module';
import { ApplicationOptions, configureApplication } from '../../src/main';
import { TypeOrmCatalogPublicVisibilityRepository } from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-catalog-authoring.repository';
import { IdentityAccessFactsUnavailableFailure } from '../../src/modules/identity/application/authentication/contracts/identity-authentication.contracts';
import { IdentityAuthenticationService } from '../../src/modules/identity/application/authentication/services/identity-authentication.service';
import {
  acquireDirectFree,
  DIRECT_FREE_PATH,
  DIRECT_FREE_UUID,
  expectDirectFreeProblem,
  observeDirectFreeRows,
  publishDirectFreeCourse,
} from './learning-direct-free.fixture';
import {
  authenticateLearningActor,
  LEARNING_ORIGIN,
  type LearningDatabase,
  progressPath,
  startLearningApplication,
  startLearningDatabase,
  withIdentity,
} from './learning.fixture';

describe('BDF-001 direct-free mounted HTTP', () => {
  let database: LearningDatabase;
  let app: INestApplication;
  const logs: string[] = [];

  beforeAll(async () => {
    database = await startLearningDatabase();
  });

  beforeEach(async () => {
    logs.length = 0;
    app = await startLearningApplication(database.source, AppModule, (target) => {
      configureApplication(
        target,
        new ApplicationOptions(undefined, { write: (line: string) => logs.push(line) }),
      );
    });
    // Keep one loopback listener open so building multiple Supertest requests does not hand
    // stale ephemeral addresses to later requests.
    await app.listen(0, '127.0.0.1');
  });

  afterEach(async () => {
    try {
      await app?.close();
    } finally {
      jest.restoreAllMocks();
    }
  });

  afterAll(async () => {
    await database?.close();
  });

  it('DF-AC-01: creates a published zero-price acquisition for a learner with no prior Enrollment', async () => {
    const { source } = database;
    await expect(source.query('SHOW server_version_num')).resolves.toEqual([
      { server_version_num: '180004' },
    ]);
    const learner = await authenticateLearningActor(app, source);
    const course = await publishDirectFreeCourse(database);
    const client = request(app.getHttpServer());
    const listing = await client.get(`/api/v1/catalog/${course.courseId}`).expect(200);
    expect(listing.body.data).toMatchObject({
      courseId: course.courseId,
      price: { amount: 0, currency: 'USD' },
    });
    const learning = await withIdentity(client.get('/api/v1/learning'), learner).expect(200);
    expect(learning.body.data).toEqual([]);
    const csrfControl = await withIdentity(
      client.put(progressPath(randomUUID(), randomUUID())),
      learner,
    )
      .set('X-CSRF-Token', 'synthetic-invalid-csrf')
      .send({ completed: true })
      .expect(403);
    expect(csrfControl.body.code).toBe('CSRF_INVALID');

    const before: unknown = await source.query(
      `SELECT last_seen_at, idle_expires_at, absolute_expires_at
         FROM ${database.schema}.identity_sessions WHERE user_id = $1`,
      [learner.id],
    );
    expect(before).toHaveLength(1);
    const acquisition = await acquireDirectFree(app, learner, course.courseId);

    expect(acquisition.status).toBe(201);
    expect(acquisition.headers['cache-control']).toBe('no-store');
    expect(acquisition.headers['set-cookie']).toBeUndefined();
    expect(acquisition.body).toEqual({
      data: {
        enrollmentTarget: expect.stringMatching(DIRECT_FREE_UUID),
        courseId: course.courseId,
        acquiredCourseRevisionId: course.revisionId,
        outcome: 'CREATED',
      },
    });
    await expect(
      source.query(
        `SELECT last_seen_at, idle_expires_at, absolute_expires_at
           FROM ${database.schema}.identity_sessions WHERE user_id = $1`,
        [learner.id],
      ),
    ).resolves.toEqual(before);
  });

  it('DF-AC-01/05: checks Origin before clearing a cookie, then distinguishes CSRF, admission-null and admission outage', async () => {
    const learner = await authenticateLearningActor(app, database.source);
    const { courseId } = await publishDirectFreeCourse(database);
    const key = randomUUID();
    const client = request(app.getHttpServer());
    const admission = jest.spyOn(
      app.get(IdentityAuthenticationService),
      'getAuthenticatedIdentity',
    );
    try {
      const wrongOrigin = await client
        .post(DIRECT_FREE_PATH)
        .set('Origin', 'https://untrusted.example.test')
        .set('Idempotency-Key', key)
        .send({ courseId });
      expectDirectFreeProblem(wrongOrigin, 403, 'CSRF_INVALID');
      expect(wrongOrigin.headers['set-cookie']).toBeUndefined();

      const staleCookie = await client
        .post(DIRECT_FREE_PATH)
        .set('Origin', LEARNING_ORIGIN)
        .set('Cookie', '__Host-session=synthetic-stale-cookie')
        .set('Idempotency-Key', key)
        .send({ courseId });
      expectDirectFreeProblem(staleCookie, 401, 'AUTHENTICATION_REQUIRED');
      expect(staleCookie.headers['set-cookie']).toEqual([
        expect.stringMatching(/^__Host-session=;/u),
      ]);

      const badToken = await acquireDirectFree(app, learner, courseId, key).set(
        'X-CSRF-Token',
        'synthetic-wrong-csrf',
      );
      expectDirectFreeProblem(badToken, 403, 'CSRF_INVALID');
      expect(badToken.headers['set-cookie']).toBeUndefined();
      expect(admission).not.toHaveBeenCalled();

      admission.mockResolvedValueOnce(null);
      const unavailableIdentity = await acquireDirectFree(app, learner, courseId, key);
      expectDirectFreeProblem(unavailableIdentity, 401, 'AUTHENTICATION_REQUIRED');
      expect(unavailableIdentity.headers['set-cookie']).toEqual([
        expect.stringMatching(/^__Host-session=;/u),
      ]);
      expect(admission).toHaveBeenCalledTimes(1);

      const privateCause = 'SYNTHETIC_BDF_PRIVATE_IDENTITY_CAUSE';
      admission.mockRejectedValueOnce(new IdentityAccessFactsUnavailableFailure(privateCause));
      const duringOutage = await acquireDirectFree(app, learner, courseId, key);
      expectDirectFreeProblem(duringOutage, 503, 'HTTP_ERROR');
      expect(duringOutage.headers['set-cookie']).toBeUndefined();
      expect(duringOutage.text).not.toContain(privateCause);
      expect(admission).toHaveBeenCalledTimes(2);
      await expect(observeDirectFreeRows(database, learner.id)).resolves.toEqual([[], []]);
    } finally {
      admission.mockRestore();
    }

    await acquireDirectFree(app, learner, courseId, key).expect(201);
  });

  it('DF-AC-01/05: rejects missing, duplicate and noncanonical keys and validates the exact raw JSON shape', async () => {
    const learner = await authenticateLearningActor(app, database.source);
    const { courseId } = await publishDirectFreeCourse(database);
    const client = request(app.getHttpServer());
    const key = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const marker = 'SYNTHETIC_BDF_PRIVATE_REQUEST_FIELD';
    // Both denial and success logs contain these digits in their correlation ID.
    const requestId = '20100000-0000-4000-8000-000000000001';
    const body = JSON.stringify({ courseId });
    const post = (): request.Test =>
      withIdentity(client.post(DIRECT_FREE_PATH), learner)
        .set('X-Request-Id', requestId)
        .type('application/json');
    // The malformed body reaches the application parser with otherwise valid admission inputs.
    const malformed = await post()
      .set('Idempotency-Key', key)
      .send(`{"courseId":"${courseId}"`)
      .expect(400)
      .expect('Content-Type', /application\/problem\+json/u);
    expect(malformed.headers['x-request-id']).toBe(requestId);
    expect(malformed.body).toEqual({
      type: 'about:blank',
      title: 'Bad Request',
      status: 400,
      detail: 'The request is invalid.',
      code: 'REQUEST_INVALID',
      requestId,
    });
    await expect(observeDirectFreeRows(database, learner.id)).resolves.toEqual([[], []]);

    const invalid = [
      post().send(body),
      post()
        .set({ 'Idempotency-Key': [key, key] })
        .send(body),
      post().set('Idempotency-Key', `${key},${key}`).send(body),
      post().set('Idempotency-Key', '').send(body),
      post().set('Idempotency-Key', key.replaceAll('-', '')).send(body),
      post().set('Idempotency-Key', `{${key}}`).send(body),
      post().set('Idempotency-Key', key).query({ courseId }).send(body),
      ...[
        '{}',
        '[]',
        '{"courseId":null}',
        '{"courseId":123}',
        '{"courseId":"not-a-uuid"}',
        `{"courseId":"${courseId}","learnerId":"${marker}"}`,
        `{"courseId":"${courseId}","__proto__":"${marker}"}`,
        `{"courseId":"${courseId}","constructor":"${marker}"}`,
      ].map((raw) => post().set('Idempotency-Key', key).send(raw)),
    ];
    for (const operation of invalid) {
      const denied = await operation;
      expectDirectFreeProblem(denied, 400, 'REQUEST_INVALID');
      expect(denied.body.requestId).toBe(requestId);
      expect(denied.text).not.toContain(marker);
      expect(denied.text).not.toContain(key);
    }
    await expect(observeDirectFreeRows(database, learner.id)).resolves.toEqual([[], []]);

    const first = await acquireDirectFree(app, learner, courseId, key.toUpperCase())
      .set('X-Request-Id', requestId)
      .expect(201);
    const replay = await acquireDirectFree(app, learner, courseId, key).expect(200);
    expect(replay.body).toEqual(first.body);
    const events = logs.map((line): unknown => JSON.parse(line));
    expect(events).toEqual(
      expect.arrayContaining(
        [400, 201].map((statusCode) =>
          expect.objectContaining({
            msg: 'http_request_completed',
            req: expect.objectContaining({ method: 'POST', id: requestId }),
            res: expect.objectContaining({ statusCode }),
          }),
        ),
      ),
    );
    const captured = logs.filter((line) => line.includes(requestId)).join('\n');
    for (const privateValue of [
      key,
      key.toUpperCase(),
      learner.cookie,
      learner.csrf,
      marker,
      courseId,
    ]) {
      expect(captured).not.toContain(privateValue);
    }
  });

  it('DF-AC-01: hides paid, missing, unlisted, owner, null-current and whole-restricted offers while allowing affected lessons', async () => {
    const { schema, source } = database;
    const learner = await authenticateLearningActor(app, source);
    const paid = await publishDirectFreeCourse(database, 10);
    const hidden = await publishDirectFreeCourse(database);
    const owned = await publishDirectFreeCourse(database);
    const noCurrent = await publishDirectFreeCourse(database);
    const whole = await publishDirectFreeCourse(database);
    const affected = await publishDirectFreeCourse(database);
    const lesson: Array<{ stable_lesson_id: string }> = await source.query(
      `SELECT stable_lesson_id FROM ${schema}.catalog_course_revision_lessons
         WHERE course_revision_id = $1`,
      [affected.revisionId],
    );
    const stableLessonId = lesson[0]?.stable_lesson_id;
    if (stableLessonId === undefined) throw new Error('Expected published lesson fixture.');
    await source.transaction(async (manager) => {
      const visibility = new TypeOrmCatalogPublicVisibilityRepository(manager);
      const unlisted = await visibility.change({
        actorId: hidden.ownerId,
        courseId: hidden.courseId,
        expectedCourseVersion: 1,
        action: 'UNLIST',
        restrictionReason: null,
        affectedStableLessonIds: [],
      });
      expect(unlisted.kind).toBe('visibility_changed');
      for (const restricted of [whole, affected]) {
        const selective = restricted === affected;
        const changed = await visibility.change({
          actorId: restricted.ownerId,
          courseId: restricted.courseId,
          expectedCourseVersion: 1,
          action: selective ? 'RESTRICT_AFFECTED_LESSONS' : 'RESTRICT_WHOLE_COURSE',
          restrictionReason: 'SIGNIFICANT_ERROR',
          affectedStableLessonIds: selective ? [stableLessonId] : [],
        });
        expect(changed.kind).toBe('visibility_changed');
      }
      await manager.query(`UPDATE ${schema}.catalog_courses SET owner_id = $2 WHERE id = $1`, [
        owned.courseId,
        learner.id,
      ]);
      await manager.query(
        `UPDATE ${schema}.catalog_courses SET current_published_revision_id = NULL WHERE id = $1`,
        [noCurrent.courseId],
      );
    });
    const denied = [
      paid.courseId,
      hidden.courseId,
      owned.courseId,
      noCurrent.courseId,
      whole.courseId,
    ];
    for (const courseId of [...denied, randomUUID()]) {
      const response = await acquireDirectFree(app, learner, courseId);
      expectDirectFreeProblem(response, 404, 'RESOURCE_NOT_FOUND');
      expect(response.body.detail).toBe('The requested resource was not found.');
      expect(response.text).not.toContain(courseId);
    }
    await expect(observeDirectFreeRows(database, learner.id)).resolves.toEqual([[], []]);
    await acquireDirectFree(app, learner, affected.courseId).expect(201);
  });

  it('DF-AC-05: publishes the mounted named envelope, UUID input, cookie/Origin/CSRF and each problem status', async () => {
    const response = await request(app.getHttpServer()).get('/api/v1/docs-json').expect(200);
    const document: OpenAPIObject = response.body;
    const operation = document.paths[DIRECT_FREE_PATH]?.post;
    expect(operation).toMatchObject({
      security: [{ preAuthSession: [] }],
      requestBody: expect.objectContaining({ required: true }),
    });
    const headers = operation?.parameters?.filter(
      (parameter) => 'in' in parameter && parameter.in === 'header',
    );
    expect(
      headers?.map((parameter) => ('name' in parameter ? parameter.name.toLowerCase() : '')),
    ).toEqual(expect.arrayContaining(['origin', 'x-csrf-token', 'idempotency-key']));
    expect(headers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'Origin', in: 'header', required: true }),
        expect.objectContaining({
          name: expect.stringMatching(/^idempotency-key$/iu),
          required: true,
          schema: { type: 'string', format: 'uuid' },
        }),
        expect.objectContaining({
          name: expect.stringMatching(/^x-csrf-token$/iu),
          required: true,
        }),
      ]),
    );
    expect(JSON.stringify(operation?.requestBody)).toContain(
      '#/components/schemas/AcquireDirectFreeCourseRequestDto',
    );
    expect(document.components?.schemas?.AcquireDirectFreeCourseRequestDto).toMatchObject({
      properties: { courseId: { type: 'string', format: 'uuid' } },
      required: ['courseId'],
    });
    const success = expect.objectContaining({
      content: {
        'application/json': {
          schema: { $ref: '#/components/schemas/AcquireDirectFreeCourseApiResponseDto' },
        },
      },
    });
    expect(operation?.responses['200']).toEqual(success);
    expect(operation?.responses['201']).toEqual(success);
    expect(document.components?.schemas?.AcquireDirectFreeCourseApiResponseDto).toMatchObject({
      properties: {
        data: { $ref: '#/components/schemas/AcquireDirectFreeCourseResponseDto' },
      },
      required: ['data'],
    });
    for (const status of ['400', '401', '403', '404', '409', '500', '503']) {
      expect(operation?.responses[status]).toMatchObject({
        content: {
          'application/problem+json': {
            schema: { $ref: '#/components/schemas/ProblemDetailsDto' },
          },
        },
      });
    }
  });
});
