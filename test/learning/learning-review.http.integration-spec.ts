import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { AppModule } from '../../src/app.module';
import { ApplicationOptions, configureApplication } from '../../src/main';
import { LearningCapturedAcquisitionScopeFactory } from '../../src/modules/learning/infrastructure/persistence/learning-captured-acquisition-scope.factory';
import {
  authenticateLearningActor,
  captureFor,
  LEARNING_ORIGIN,
  progressPath,
  publishInitialFixture,
  restrictLearningCourse,
  startLearningApplication,
  startLearningDatabase,
  unrecordedAcquiredFixture,
  withIdentity,
  type LearningDatabase,
} from './learning.fixture';
import {
  expectReviewProblem,
  getReview,
  grantReviewAcquisition,
  putReview,
  readReviews,
  reviewPath,
  revokeReviewAcquisition,
} from './learning-review.fixture';

describe('Private learner review HTTP', () => {
  let database: LearningDatabase;
  let app: INestApplication;
  const requests: string[] = [];

  beforeAll(async () => {
    database = await startLearningDatabase();
  });

  beforeEach(async () => {
    requests.length = 0;
    app = await startLearningApplication(database.source, AppModule, (target) => {
      configureApplication(
        target,
        new ApplicationOptions(undefined, { write: (line: string) => requests.push(line) }),
      );
    });
    await app.listen(0, '127.0.0.1');
  });

  afterEach(async () => {
    await app?.close();
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await database?.close();
  });

  it('LR-AC-08: an authenticated eligible learner without a review receives the review-specific problem', async () => {
    const { source } = database;
    await expect(source.query('SHOW server_version_num')).resolves.toEqual([
      { server_version_num: '180004' },
    ]);
    const actor = await authenticateLearningActor(app, source);
    const lesson = { id: randomUUID(), title: 'Eligible learner control', order: 0 };
    const course = await publishInitialFixture(source, [lesson]);
    const enrollment = await source.transaction((manager) =>
      LearningCapturedAcquisitionScopeFactory.withManager({
        manager,
      }).scope.grantCapturedAcquisition.grantCapturedAcquisition(captureFor(actor.id, course)),
    );
    expect(enrollment.outcome).toBe('CREATED');

    const client = request(app.getHttpServer());
    const control = await withIdentity(
      client.put(progressPath(enrollment.enrollmentId, lesson.id)),
      actor,
    )
      .send({ completed: true })
      .expect(200);
    expect(control.body.data.completedAt).toEqual(expect.any(String));

    const response = await withIdentity(
      client.get(`/api/v1/learning/courses/${course.id}/review`),
      actor,
    )
      .expect('Content-Type', /application\/problem\+json/u)
      .expect(404);
    expect(response.body).toMatchObject({ status: 404, code: 'review_not_found' });
    expectReviewProblem(response, 'review_not_found', [actor.id, enrollment.enrollmentId]);
  });

  it('LR-AC-01: rejects exact-field, rating, text and path violations without a write', async () => {
    const { source } = database;
    const actor = await authenticateLearningActor(app, source);
    const course = await publishInitialFixture(source, []);
    await source.transaction((manager) =>
      grantReviewAcquisition(manager, captureFor(actor.id, course)),
    );
    const client = request(app.getHttpServer());
    const url = reviewPath(course.id);
    const marker = 'SYNTHETIC_PRIVATE_EXACT_FIELDS';
    const rawInputs = [
      '{}',
      '{"rating":3}',
      '{"body":null}',
      '{"rating":0,"body":null}',
      '{"rating":6,"body":null}',
      '{"rating":1.5,"body":null}',
      '{"rating":"3","body":null}',
      '{"rating":null,"body":null}',
      '{"rating":true,"body":null}',
      '{"rating":3,"body":42}',
      '{"rating":3,"body":{}}',
      '{"rating":3,"body":[]}',
      '{"rating":3,"body":""}',
      '{"rating":3,"body":"  \\n\\t "}',
      '{"rating":3,"body":"x\\u0000y"}',
      '{"rating":3,"body":"x\\ud800y"}',
      '{"rating":3,"body":"x\\udc00y"}',
      '{"rating":3,"body":"\\ud800\\ud800"}',
      `{"rating":3,"body":null,"__proto__":{"ignored":"${marker}"}}`,
      `{"rating":3,"body":null,"constructor":"${marker}"}`,
      `{"rating":3,"body":null,"actorId":"${marker}"}`,
      `{"rating":3,"body":null,"learnerId":"${marker}"}`,
      `{"rating":3,"body":null,"courseId":"${marker}"}`,
      `{"rating":3,"body":null,"updatedAt":"${marker}"}`,
      JSON.stringify({ rating: 3, body: '😀'.repeat(2001) }),
      '[{"rating":3,"body":null}]',
      'null',
    ];
    for (const raw of rawInputs) {
      const response = await withIdentity(client.put(url), actor)
        .set('Content-Type', 'application/json')
        .send(raw);
      expect({
        status: response.status,
        mediaType: response.type,
        code: response.body.code,
      }).toEqual({
        status: 400,
        mediaType: 'application/problem+json',
        code: 'REQUEST_INVALID',
      });
      expect(response.text).not.toContain(marker);
    }
    const badPath = reviewPath('not-a-uuid');
    await withIdentity(client.put(badPath), actor).send({ rating: 3, body: null }).expect(400);
    await withIdentity(client.get(badPath), actor).expect(400);
    await withIdentity(client.get(url).query({ learnerId: randomUUID() }), actor).expect(400);
    await withIdentity(client.get(url), actor).send({ actorId: randomUUID() }).expect(400);
    await expect(readReviews(database, course.id)).resolves.toEqual([]);

    // The decomposed character and astral characters count only after NFC and trimming.
    const normalized = 'é' + '😀'.repeat(1999);
    const result = await putReview(app, actor, course.id, {
      rating: 5,
      body: '  e\u0301' + '😀'.repeat(1999) + '\u00a0 ',
    }).expect(200);
    expect(result.body.data.body).toBe(normalized);
    await expect(readReviews(database, course.id)).resolves.toEqual([
      expect.objectContaining({ learner_id: actor.id, rating: 5, body: normalized }),
    ]);
    await withIdentity(client.put(url), actor)
      .set('Content-Type', 'application/json')
      .send('{"rating":1,"body":null,"constructor":"ERASED"}')
      .expect(400);
    await expect(readReviews(database, course.id)).resolves.toEqual([
      expect.objectContaining({ learner_id: actor.id, rating: 5, body: normalized }),
    ]);
  });

  it('LR-AC-02/08: first null, normalized retain, edit, clear and repeat preserve one review', async () => {
    const { source } = database;
    const actor = await authenticateLearningActor(app, source);
    const course = await publishInitialFixture(source, []);
    await source.transaction((manager) =>
      grantReviewAcquisition(manager, captureFor(actor.id, course)),
    );
    const first = await putReview(app, actor, course.id, { rating: 1, body: null })
      .expect('Cache-Control', /(?:^|,\s*)no-store(?:,|$)/u)
      .expect(200);
    expect(first.body).toEqual({
      data: {
        courseId: course.id,
        rating: 1,
        body: null,
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
      },
    });
    const [persisted] = await readReviews(database, course.id);
    if (persisted === undefined) throw new Error('The first save has no durable review.');
    expect(first.body.data.createdAt).toBe(persisted.created_at.toISOString());
    const saves = [
      { rating: 5, submitted: '  cafe\u0301  ', expected: 'café' },
      { rating: 3, submitted: 'café', expected: 'café' },
      { rating: 4, submitted: 'replacement', expected: 'replacement' },
      { rating: 2, submitted: null, expected: null },
      { rating: 2, submitted: null, expected: null },
    ];
    for (const save of saves) {
      const result = await putReview(app, actor, course.id, {
        rating: save.rating,
        body: save.submitted,
      }).expect(200);
      const [durable] = await readReviews(database, course.id);
      if (durable === undefined) throw new Error('The editor update has no durable review.');
      expect(durable).toEqual({
        ...persisted,
        rating: save.rating,
        body: save.expected,
        updated_at: expect.any(Date),
      });
      expect(result.body).toEqual({
        data: {
          courseId: course.id,
          rating: save.rating,
          body: save.expected,
          createdAt: persisted.created_at.toISOString(),
          updatedAt: durable.updated_at.toISOString(),
        },
      });
      expect(durable.updated_at.getTime()).toBeGreaterThanOrEqual(persisted.created_at.getTime());
      const prefill = await getReview(app, actor, course.id)
        .expect('Cache-Control', /(?:^|,\s*)no-store(?:,|$)/u)
        .expect(200);
      expect(prefill.body).toEqual(result.body);
      expect(await readReviews(database, course.id)).toEqual([durable]);
    }
  });

  it('LR-AC-03/08: separates reviews by both actor and course and rejects an enrolled owner', async () => {
    const { source, schema } = database;
    const learner = await authenticateLearningActor(app, source);
    const otherLearner = await authenticateLearningActor(app, source);
    const owner = await authenticateLearningActor(app, source);
    const course = await publishInitialFixture(source, []);
    const unrelated = await publishInitialFixture(source, []);
    await source.query(`UPDATE ${schema}.catalog_courses SET owner_id = $2 WHERE id = $1`, [
      course.id,
      owner.id,
    ]);
    await source.transaction(async (manager) => {
      await grantReviewAcquisition(manager, captureFor(learner.id, course));
      await grantReviewAcquisition(manager, captureFor(otherLearner.id, unrelated));
      await grantReviewAcquisition(manager, captureFor(owner.id, course));
    });

    const marker = 'SYNTHETIC_FIRST_LEARNER_REVIEW';
    const original = await putReview(app, learner, course.id, { rating: 2, body: marker }).expect(
      200,
    );
    expectReviewProblem(
      await getReview(app, otherLearner, course.id),
      'learning_review_not_allowed',
      [learner.id, marker, course.revisionId],
    );
    expectReviewProblem(
      await putReview(app, otherLearner, course.id, { rating: 4, body: null }),
      'learning_review_not_allowed',
    );
    expectReviewProblem(await getReview(app, learner, unrelated.id), 'learning_review_not_allowed');
    for (const response of [
      await getReview(app, owner, course.id),
      await putReview(app, owner, course.id, { rating: 1, body: null }),
    ]) {
      expectReviewProblem(response, 'self_review_forbidden', [owner.id, learner.id, marker]);
    }
    await source.transaction((manager) =>
      grantReviewAcquisition(manager, captureFor(otherLearner.id, course)),
    );
    expectReviewProblem(await getReview(app, otherLearner, course.id), 'review_not_found', [
      marker,
    ]);
    expectReviewProblem(await getReview(app, otherLearner, unrelated.id), 'review_not_found', [
      marker,
    ]);
    const other = await putReview(app, otherLearner, course.id, { rating: 4, body: null }).expect(
      200,
    );
    const firstPrefill = await getReview(app, learner, course.id).expect(200);
    const secondPrefill = await getReview(app, otherLearner, course.id).expect(200);
    expect(firstPrefill.body).toEqual(original.body);
    expect(secondPrefill.body).toEqual(other.body);
    expect(secondPrefill.body.data).toMatchObject({ courseId: course.id, rating: 4, body: null });
    await expect(readReviews(database, course.id)).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ learner_id: learner.id, rating: 2, body: marker }),
        expect.objectContaining({ learner_id: otherLearner.id, rating: 4, body: null }),
      ]),
    );
    expect(await readReviews(database, course.id)).toHaveLength(2);
    await expect(readReviews(database, unrelated.id)).resolves.toEqual([]);
  });

  it('LR-AC-03: denies revoked and both course-wide restriction shapes with opaque problems', async () => {
    const { source } = database;
    const actor = await authenticateLearningActor(app, source);
    const lesson = { id: randomUUID(), title: 'Restricted fixture', order: 0 };
    const revoked = await publishInitialFixture(source, []);
    const whole = await publishInitialFixture(source, []);
    const affected = await publishInitialFixture(source, [lesson]);
    const capture = captureFor(actor.id, revoked);
    const revokedId = await source.transaction(async (manager) => {
      await grantReviewAcquisition(manager, captureFor(actor.id, whole));
      await grantReviewAcquisition(manager, captureFor(actor.id, affected));
      return grantReviewAcquisition(manager, capture);
    });
    await expect(revokeReviewAcquisition(app, capture)).resolves.toEqual({
      outcome: 'REVOKED',
      enrollmentId: revokedId,
    });
    await source.transaction((manager) => restrictLearningCourse(manager, whole));
    await source.transaction((manager) => restrictLearningCourse(manager, affected, [lesson.id]));
    for (const unavailable of [revoked, whole, affected]) {
      const hidden = [revokedId, unavailable.revisionId, actor.id, 'SIGNIFICANT_ERROR'];
      expectReviewProblem(
        await getReview(app, actor, unavailable.id),
        'learning_review_not_allowed',
        hidden,
      );
      expectReviewProblem(
        await putReview(app, actor, unavailable.id, { rating: 1, body: null }),
        'learning_review_not_allowed',
        hidden,
      );
      await expect(readReviews(database, unavailable.id)).resolves.toEqual([]);
    }
  });

  it('LR-AC-03/07: returns the same opaque 500 for missing Course and unresolved ACTIVE acquisition', async () => {
    const { source } = database;
    const actor = await authenticateLearningActor(app, source);
    const course = await publishInitialFixture(source, []);
    const unresolved = await unrecordedAcquiredFixture(source, course);
    const enrollmentId = await source.transaction((manager) =>
      grantReviewAcquisition(manager, captureFor(actor.id, unresolved)),
    );
    const absent = randomUUID();
    const marker = 'SYNTHETIC_PRIVATE_REVIEW_500';
    for (const id of [course.id, absent]) {
      expectReviewProblem(await getReview(app, actor, id), 'INTERNAL_ERROR', [
        actor.id,
        course.ownerId,
        unresolved.revisionId,
        enrollmentId,
      ]);
      const failure = await putReview(app, actor, id, { rating: 3, body: marker });
      expectReviewProblem(failure, 'INTERNAL_ERROR', [marker, enrollmentId, unresolved.revisionId]);
      const log = requests.find((line) => line.includes(failure.body.requestId));
      expect(log).toEqual(expect.any(String));
      expect(log).not.toContain(marker);
      expect(log).not.toContain(actor.cookie);
      expect(log).not.toContain(actor.csrf);
    }
    await expect(readReviews(database, course.id)).resolves.toEqual([]);
  });

  it('LR-AC-07: retains real authentication, Origin, CSRF and CORS policies', async () => {
    const { source } = database;
    const actor = await authenticateLearningActor(app, source);
    const course = await publishInitialFixture(source, []);
    await source.transaction((manager) =>
      grantReviewAcquisition(manager, captureFor(actor.id, course)),
    );
    const client = request(app.getHttpServer());
    const url = reviewPath(course.id);
    const input = { rating: 3, body: null };
    const anonymous = [
      await client.get(url),
      await client.put(url).set('Origin', LEARNING_ORIGIN).send(input),
    ];
    for (const response of anonymous) {
      expect(response.type).toBe('application/problem+json');
      expect(response.body).toMatchObject({ status: 401, code: 'AUTHENTICATION_REQUIRED' });
    }
    const untrustedOrigin = 'https://foreign.example.test';
    const deniedRequests = [
      () => client.put(url).set('Cookie', actor.cookie).set('X-CSRF-Token', actor.csrf),
      () => withIdentity(client.put(url), actor).set('Origin', untrustedOrigin),
      () => withIdentity(client.put(url), actor).set('X-CSRF-Token', 'wrong'),
      () => client.put(url).set('Cookie', actor.cookie).set('Origin', LEARNING_ORIGIN),
    ];
    for (const denied of deniedRequests) {
      const response = await denied().send(input).expect(403);
      expect(response.type).toBe('application/problem+json');
      expect(response.body).toMatchObject({ status: 403, code: 'CSRF_INVALID' });
    }
    await expect(readReviews(database, course.id)).resolves.toEqual([]);
    const trusted = await client
      .options(url)
      .set('Origin', LEARNING_ORIGIN)
      .set('Access-Control-Request-Method', 'PUT')
      .expect(204);
    expect(trusted.headers['access-control-allow-origin']).toBe(LEARNING_ORIGIN);
    expect(trusted.headers['access-control-allow-credentials']).toBe('true');
    expect(trusted.headers['access-control-allow-methods']).toMatch(/\bPUT\b/u);
    const foreign = await client
      .options(url)
      .set('Origin', untrustedOrigin)
      .set('Access-Control-Request-Method', 'PUT');
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined();
    await putReview(app, actor, course.id, input).expect(200);
  });

  it('LR-AC-01/07/08: serves the private editor and exact nullable DTOs in mounted OpenAPI', async () => {
    const response = await request(app.getHttpServer()).get('/api/v1/docs-json').expect(200);
    const operationPath = '/api/v1/learning/courses/{courseId}/review';
    const paths = Object.keys(response.body.paths).filter((path) => path.includes('/review'));
    expect(paths.filter((path) => path.startsWith('/api/v1/learning'))).toEqual([operationPath]);
    const path = response.body.paths[operationPath];
    expect(Object.keys(path).sort()).toEqual(['get', 'put']);
    for (const method of ['get', 'put']) {
      const operation = path[method];
      const courseParameter = expect.objectContaining({
        name: 'courseId',
        in: 'path',
        required: true,
        schema: expect.objectContaining({ type: 'string', format: 'uuid' }),
      });
      const csrfParameter = expect.objectContaining({
        name: 'x-csrf-token',
        in: 'header',
        required: true,
      });
      expect(operation.parameters).toEqual(
        method === 'get'
          ? [courseParameter]
          : expect.arrayContaining([courseParameter, csrfParameter]),
      );
      expect(operation.parameters).toHaveLength(method === 'get' ? 1 : 2);
      expect(operation.security).toEqual([{ preAuthSession: [] }]);
      const errors =
        method === 'get' ? ['400', '401', '403', '404', '500'] : ['400', '401', '403', '500'];
      for (const status of errors) {
        expect(operation.responses[status].content['application/problem+json'].schema).toEqual({
          $ref: '#/components/schemas/ProblemDetailsDto',
        });
      }
      const success = operation.responses['200'];
      expect(success.headers['Cache-Control']).toMatchObject({ schema: { example: 'no-store' } });
      const envelopeRef: string = success.content['application/json'].schema.$ref;
      const envelope = response.body.components.schemas[envelopeRef.split('/').at(-1) ?? ''];
      expect(Object.keys(envelope.properties)).toEqual(['data']);
      const dataRef: string = schemaReference(envelope.properties.data);
      const output = response.body.components.schemas[dataRef.split('/').at(-1) ?? ''];
      expect(Object.keys(output.properties).sort()).toEqual([
        'body',
        'courseId',
        'createdAt',
        'rating',
        'updatedAt',
      ]);
      expect([...output.required].sort()).toEqual(Object.keys(output.properties).sort());
      expect(output.properties.body).toMatchObject({ type: 'string', nullable: true });
      expect(output.properties.createdAt).toMatchObject({ type: 'string', format: 'date-time' });
      expect(output.properties.updatedAt).toMatchObject({ type: 'string', format: 'date-time' });
    }
    expect(path.get.requestBody).toBeUndefined();
    expect(path.put.requestBody.required).toBe(true);
    const requestShape = path.put.requestBody.content['application/json'].schema;
    const inputRef: string = schemaReference(requestShape);
    const input = response.body.components.schemas[inputRef.split('/').at(-1) ?? ''];
    expect(Object.keys(input.properties).sort()).toEqual(['body', 'rating']);
    expect([...input.required].sort()).toEqual(['body', 'rating']);
    expect(
      requestShape.maxProperties === 2 ||
        requestShape.additionalProperties === false ||
        input.additionalProperties === false,
    ).toBe(true);
    expect(input.properties.rating).toMatchObject({ type: 'integer', minimum: 1, maximum: 5 });
    expect(input.properties.body).toMatchObject({
      type: 'string',
      nullable: true,
      description: expect.stringMatching(/NFC.*trimming.*1 to 2000 Unicode code points/u),
    });
  });
});

interface SwaggerReference {
  readonly $ref?: string;
  readonly allOf?: readonly SwaggerReference[];
}

function schemaReference(schema: SwaggerReference): string {
  const reference = schema.$ref ?? schema.allOf?.[0]?.$ref;
  if (reference === undefined) throw new Error('Expected a named OpenAPI component.');
  return reference;
}
