import { randomBytes, randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import request, { type Test } from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../src/app.module';
import { configureApplication } from '../../src/main';
import { TypeOrmCatalogLearningSnapshotFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-learning-snapshot.factory';
import {
  REVOKE_ACQUISITION_ACCESS_PORT,
  type RevokeAcquisitionAccessPort,
} from '../../src/modules/learning/application/contracts/revoke-acquisition.contracts';
import { LearningCapturedAcquisitionScopeFactory } from '../../src/modules/learning/infrastructure/persistence/learning-captured-acquisition-scope.factory';
import { allocateLoopbackPort } from '../fixtures/catalog-publication-lock.fixture';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  type IsolatedPostgresRun,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';
import {
  afterRunnerQuery,
  authenticateLearningActor,
  captureFor,
  databaseSchema,
  progressPath,
  publishInitialFixture,
  restrictLearningCourse,
  type FixtureCapture,
  type LearningActor,
  withIdentity,
} from './learning.fixture';
import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import { acquireDirectFree, publishDirectFreeCourse } from './learning-direct-free.fixture';

describe('Learning organization HTTP contract', () => {
  let app: INestApplication;
  let run: IsolatedPostgresRun | undefined;

  beforeAll(async () => {
    const plan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(
        randomBytes(32).toString('hex'),
        await allocateLoopbackPort(),
      ),
    );
    run = await startIsolatedPostgres(plan);
    await run.migrate({ createDataSource: createIdentityDataSource });
    const database = createIsolatedPostgresDatabaseOptions(plan);
    jest.replaceProperty(process, 'env', {
      ...process.env,
      NODE_ENV: 'test',
      CORS_ALLOWED_ORIGINS: 'http://localhost:4200',
      IDENTITY_THROTTLE_HMAC_SECRET: randomBytes(32).toString('base64url'),
      DATABASE_HOST: database.host,
      DATABASE_PORT: String(database.port),
      DATABASE_USERNAME: database.username,
      DATABASE_PASSWORD: database.password,
      DATABASE_NAME: database.database,
      DATABASE_SCHEMA: database.schema,
    });
  });

  beforeEach(async () => {
    app = await NestFactory.create(AppModule, { abortOnError: false, logger: false });
    configureApplication(app);
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await run?.cleanup();
  });

  it('returns the owner-scoped Active view with organization fields', async () => {
    const source = app.get(DataSource);
    const actor = await authenticateLearningActor(app, source);
    const course = await publishInitialFixture(source, []);
    const enrollmentTarget = await grant(source, captureFor(actor.id, course));

    const response = await withIdentity(
      request(app.getHttpServer()).get('/api/v1/learning?organizationState=ACTIVE'),
      actor,
    ).expect(200);

    expect(response.body.data).toEqual([
      expect.objectContaining({
        enrollmentTarget,
        organizationState: 'ACTIVE',
        archivedAt: null,
        organizationVersion: '0',
      }),
    ]);
    expect(response.body.links.current).toContain('organizationState=ACTIVE');
  });

  it('keeps the omitted legacy history shape while filtering both organization views', async () => {
    const source = app.get(DataSource);
    const actor = await authenticateLearningActor(app, source);
    const foreign = await authenticateLearningActor(app, source);
    const course = await publishInitialFixture(source, []);
    const active = await grant(source, captureFor(actor.id, course));
    const archived = await grant(source, captureFor(actor.id, course));
    const foreignTarget = await grant(source, captureFor(foreign.id, course));
    const table = `${databaseSchema(source)}.learning_enrollments`;

    await source.query(
      `UPDATE ${table}
        SET archived_at = '2026-12-16T00:00:00.123Z', organization_version = 1
        WHERE enrollment_id = $1`,
      [archived],
    );
    const client = request(app.getHttpServer());
    const legacy = await withIdentity(client.get('/api/v1/learning'), actor).expect(200);
    const activeResponse = await withIdentity(
      client.get('/api/v1/learning?organizationState=ACTIVE&page=1&limit=1'),
      actor,
    ).expect(200);
    const archivedResponse = await withIdentity(
      client.get('/api/v1/learning?organizationState=ARCHIVED&page=1&limit=1'),
      actor,
    ).expect(200);

    expect(legacy.body.data.map((item: EnrollmentTargetItem) => item.enrollmentTarget)).toEqual(
      expect.arrayContaining([active, archived]),
    );
    expect(legacy.body.data[0]).not.toHaveProperty('organizationState');
    expect(activeResponse.body.data).toEqual([
      expect.objectContaining({
        enrollmentTarget: active,
        organizationState: 'ACTIVE',
        archivedAt: null,
        organizationVersion: '0',
      }),
    ]);
    expect(archivedResponse.body.data).toEqual([
      expect.objectContaining({
        enrollmentTarget: archived,
        organizationState: 'ARCHIVED',
        archivedAt: '2026-12-16T00:00:00.123Z',
        organizationVersion: '1',
      }),
    ]);
    for (const response of [activeResponse, archivedResponse]) {
      expect(response.body.links.current).toContain('organizationState=');
      expect(response.body.meta).toMatchObject({ totalItems: 1, totalPages: 1 });
      expect(JSON.stringify(response.body)).not.toContain(foreignTarget);
    }
  });

  it('performs a versioned archive, replay and stale inverse without exposing state on conflict', async () => {
    const source = app.get(DataSource);
    const actor = await authenticateLearningActor(app, source);
    const course = await publishInitialFixture(source, []);
    const enrollmentTarget = await grant(source, captureFor(actor.id, course));
    const client = request(app.getHttpServer());

    const archived = await organizationRequest(
      client,
      actor,
      enrollmentTarget,
      'ARCHIVED',
      '0',
    ).expect(200);
    const replay = await organizationRequest(
      client,
      actor,
      enrollmentTarget,
      'ARCHIVED',
      '0',
    ).expect(200);
    const stale = await organizationRequest(client, actor, enrollmentTarget, 'ACTIVE', '0').expect(
      409,
    );

    expect(archived.headers['cache-control']).toBe('no-store');
    expect(archived.body.data).toMatchObject({
      enrollmentTarget,
      organizationState: 'ARCHIVED',
      organizationVersion: '1',
      archivedAt: expect.any(String),
    });
    expect(replay.body.data).toEqual(archived.body.data);
    expect(stale.headers['cache-control']).toBe('no-store');
    expect(stale.type).toBe('application/problem+json');
    expect(stale.body).toMatchObject({ status: 409, code: 'LEARNING_ORGANIZATION_CONFLICT' });
    expect(stale.body).not.toHaveProperty('data');
    expect(stale.body).not.toHaveProperty('organizationState');
  });

  it('rejects a changing request at the maximum organization version without mutation', async () => {
    const source = app.get(DataSource);
    const actor = await authenticateLearningActor(app, source);
    const course = await publishInitialFixture(source, []);
    const enrollmentTarget = await grant(source, captureFor(actor.id, course));
    const table = `${databaseSchema(source)}.learning_enrollments`;
    await source.query(
      `UPDATE ${table} SET organization_version = 9223372036854775807
       WHERE enrollment_id = $1`,
      [enrollmentTarget],
    );

    const response = await organizationRequest(
      request(app.getHttpServer()),
      actor,
      enrollmentTarget,
      'ARCHIVED',
      '9223372036854775807',
    ).expect(503);

    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toMatchObject({
      status: 503,
      code: 'LEARNING_ORGANIZATION_UNAVAILABLE',
    });
    await expect(
      source.query(
        `SELECT archived_at, organization_version::text FROM ${table} WHERE enrollment_id = $1`,
        [enrollmentTarget],
      ),
    ).resolves.toEqual([{ archived_at: null, organization_version: '9223372036854775807' }]);
  });

  it('gives newly created paid and direct-free enrollments active organization defaults', async () => {
    const source = app.get(DataSource);
    const actor = await authenticateLearningActor(app, source);
    const paidCourse = await publishInitialFixture(source, []);
    const directFreeCourse = await publishDirectFreeCourse({
      source,
      schema: databaseSchema(source),
      close: async () => undefined,
    });
    const paidTarget = await grant(source, captureFor(actor.id, paidCourse));
    const directFree = await acquireDirectFree(app, actor, directFreeCourse.courseId).expect(201);
    const directFreeTarget: unknown = directFree.body.data?.enrollmentTarget;
    if (typeof directFreeTarget !== 'string') {
      throw new Error('Expected a direct-free enrollment target.');
    }

    await expect(
      source.query(
        `SELECT enrollment_id, archived_at, organization_version::text
           FROM ${databaseSchema(source)}.learning_enrollments
          WHERE enrollment_id = ANY($1::uuid[])
          ORDER BY enrollment_id`,
        [[paidTarget, directFreeTarget]],
      ),
    ).resolves.toEqual(
      [paidTarget, directFreeTarget].sort().map((enrollment_id) => ({
        enrollment_id,
        archived_at: null,
        organization_version: '0',
      })),
    );
  });

  it('applies no-store before authentication, CSRF, parser and validation failures', async () => {
    const source = app.get(DataSource);
    const actor = await authenticateLearningActor(app, source);
    const course = await publishInitialFixture(source, []);
    const enrollmentTarget = await grant(source, captureFor(actor.id, course));
    const client = request(app.getHttpServer());
    const target = organizationPath(enrollmentTarget);
    const malformed = await client
      .put(target)
      .set('Content-Type', 'application/json')
      .set('Cookie', actor.cookie)
      .set('Origin', 'http://localhost:4200')
      .set('X-CSRF-Token', actor.csrf)
      .send('{')
      .expect(400);
    const unauthenticated = await client
      .get('/api/v1/learning?organizationState=ACTIVE')
      .expect(401);
    const csrf = await client
      .put(target)
      .set('Cookie', actor.cookie)
      .set('Origin', 'https://foreign.example.test')
      .set('X-CSRF-Token', actor.csrf)
      .send({ organizationState: 'ARCHIVED', expectedOrganizationVersion: '0' })
      .expect(403);
    const invalid = await withIdentity(client.put(target), actor)
      .send({ organizationState: 'ARCHIVED', expectedOrganizationVersion: '00', extra: true })
      .expect(400);
    const overLimit = await withIdentity(client.put(target), actor)
      .set('Content-Type', 'application/json')
      .send(
        JSON.stringify({
          organizationState: 'ARCHIVED',
          expectedOrganizationVersion: '0',
          padding: 'x'.repeat(200 * 1024),
        }),
      )
      .expect(413);
    const [afterOverLimit] = await source.query(
      `SELECT archived_at, organization_version::text FROM ${databaseSchema(source)}.learning_enrollments
       WHERE enrollment_id = $1`,
      [enrollmentTarget],
    );
    const authenticatedRead = await withIdentity(
      client.get('/api/v1/learning?organizationState=ACTIVE'),
      actor,
    ).expect(200);
    const listHead = await withIdentity(client.head('/api/v1/learning'), actor).expect(200);
    const upperTrailingOrganization = await withIdentity(
      client.put(`${target.toUpperCase()}/`),
      actor,
    )
      .send({ organizationState: 'ACTIVE', expectedOrganizationVersion: '0' })
      .expect(200);
    const listPost = await withIdentity(client.post('/api/v1/learning'), actor)
      .send({})
      .expect(404);
    const organizationTypo = await withIdentity(client.put(`${target}z`), actor)
      .send({ organizationState: 'ACTIVE', expectedOrganizationVersion: '0' })
      .expect(404);

    for (const response of [malformed, unauthenticated, csrf, invalid, overLimit]) {
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.type).toBe('application/problem+json');
    }
    expect(malformed.body).toMatchObject({ status: 400, code: 'REQUEST_INVALID' });
    expect(csrf.body).toMatchObject({ status: 403, code: 'CSRF_INVALID' });
    expect(overLimit.body).toMatchObject({ status: 413, code: 'PAYLOAD_TOO_LARGE' });
    expect(afterOverLimit).toEqual({ archived_at: null, organization_version: '0' });
    expect(authenticatedRead.headers['cache-control']).toBe('no-store');
    expect(listHead.headers['cache-control']).toBe('no-store');
    expect(upperTrailingOrganization.headers['cache-control']).toBe('no-store');
    for (const response of [listPost, organizationTypo]) {
      expect(response.headers['cache-control']).toBeUndefined();
    }
  });

  it('rolls back the real organization update and returns a safe no-store problem', async () => {
    const source = app.get(DataSource);
    const actor = await authenticateLearningActor(app, source);
    const course = await publishInitialFixture(source, []);
    const enrollmentTarget = await grant(source, captureFor(actor.id, course));
    const table = `${databaseSchema(source)}.learning_enrollments`;
    const [before] = await source.query(
      `SELECT archived_at, organization_version::text, updated_at
         FROM ${table} WHERE enrollment_id = $1`,
      [enrollmentTarget],
    );
    const original = source.createQueryRunner.bind(source);
    const observations: jest.SpyInstance[] = [];
    let updateObserved = false;
    const factory = jest.spyOn(source, 'createQueryRunner').mockImplementation((mode) => {
      const runner = original(mode);
      observations.push(
        afterRunnerQuery(runner, (sql, parameters) => {
          if (
            !updateObserved &&
            /^update\b[\s\S]*learning_enrollments/u.test(sql) &&
            parameters.includes(enrollmentTarget)
          ) {
            updateObserved = true;
            throw new Error('Synthetic post-update rollback.');
          }
        }),
      );
      return runner;
    });
    try {
      const response = await organizationRequest(
        request(app.getHttpServer()),
        actor,
        enrollmentTarget,
        'ARCHIVED',
        '0',
      ).expect(500);
      expect(updateObserved).toBe(true);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.type).toBe('application/problem+json');
      expect(response.body).toMatchObject({ status: 500, code: 'INTERNAL_ERROR' });
      expect(response.body).not.toHaveProperty('data');
      await expect(
        source.query(
          `SELECT archived_at, organization_version::text, updated_at
             FROM ${table} WHERE enrollment_id = $1`,
          [enrollmentTarget],
        ),
      ).resolves.toEqual([before]);
    } finally {
      factory.mockRestore();
      for (const observation of observations) observation.mockRestore();
    }
  });

  it('preserves available study before and after archive and leaves revoked study denied', async () => {
    const source = app.get(DataSource);
    const actor = await authenticateLearningActor(app, source);
    const lessonId = randomUUID();
    const course = await publishInitialFixture(source, [
      { id: lessonId, title: 'Organization', order: 0 },
    ]);
    const capture = captureFor(actor.id, course);
    const enrollmentTarget = await grant(source, capture);
    const client = request(app.getHttpServer());
    const table = `${databaseSchema(source)}.learning_enrollments`;

    await withIdentity(client.get(progressPath(enrollmentTarget, lessonId)), actor).expect(200);
    await withIdentity(client.put(progressPath(enrollmentTarget, lessonId)), actor)
      .send({ completed: true })
      .expect(200);
    const [beforeOrganization] = await source.query(
      `SELECT updated_at FROM ${table} WHERE enrollment_id = $1`,
      [enrollmentTarget],
    );
    await organizationRequest(client, actor, enrollmentTarget, 'ARCHIVED', '0').expect(200);
    await withIdentity(client.get(progressPath(enrollmentTarget, lessonId)), actor).expect(200);
    await expect(
      source.query(`SELECT updated_at FROM ${table} WHERE enrollment_id = $1`, [enrollmentTarget]),
    ).resolves.toEqual([beforeOrganization]);
    await expect(
      source.query(
        `SELECT completed_at FROM ${databaseSchema(source)}.learning_lesson_progress
         WHERE learner_id = $1 AND stable_lesson_id = $2`,
        [actor.id, lessonId],
      ),
    ).resolves.toEqual([{ completed_at: expect.any(Date) }]);
    const revoke = app.get<RevokeAcquisitionAccessPort>(REVOKE_ACQUISITION_ACCESS_PORT);
    await revoke.revokeAcquisitionAccess({
      acquisitionId: capture.acquisitionId,
      sourceOrderId: capture.capturedOrderId,
      sourceEventId: randomUUID(),
      revokedAt: '2026-12-16T00:00:00.000Z',
    });
    await organizationRequest(client, actor, enrollmentTarget, 'ACTIVE', '1').expect(200);
    const denied = await withIdentity(
      client.get(progressPath(enrollmentTarget, lessonId)),
      actor,
    ).expect(404);
    expect(denied.body.code).toBe('LEARNING_TARGET_NOT_FOUND');
  });

  it('retains a restricted public notice and study denial after archive', async () => {
    const source = app.get(DataSource);
    const actor = await authenticateLearningActor(app, source);
    const lessonId = randomUUID();
    const course = await publishInitialFixture(source, [
      { id: lessonId, title: 'Restricted organization', order: 0 },
    ]);
    const enrollmentTarget = await grant(source, captureFor(actor.id, course));
    await source.transaction((manager) => restrictLearningCourse(manager, course));
    const realFactory = TypeOrmCatalogLearningSnapshotFactory.withManager.bind(
      TypeOrmCatalogLearningSnapshotFactory,
    );
    const notice = 'Synthetic public restriction notice';
    const restriction = jest
      .spyOn(TypeOrmCatalogLearningSnapshotFactory, 'withManager')
      .mockImplementation((manager) => {
        const ports = realFactory(manager);
        return {
          ...ports,
          restriction: {
            resolve: async (input) => ({
              ...(await ports.restriction.resolve(input)),
              publicReason: notice,
            }),
          },
        };
      });
    const client = request(app.getHttpServer());
    try {
      const before = await withIdentity(
        client.get(progressPath(enrollmentTarget, lessonId)),
        actor,
      ).expect(403);
      expect(before.body.code).toBe('LEARNING_ACCESS_DENIED');
      await organizationRequest(client, actor, enrollmentTarget, 'ARCHIVED', '0').expect(200);
      const after = await withIdentity(
        client.get(progressPath(enrollmentTarget, lessonId)),
        actor,
      ).expect(403);
      expect(after.body.code).toBe('LEARNING_ACCESS_DENIED');
      const archived = await withIdentity(
        client.get('/api/v1/learning?organizationState=ARCHIVED'),
        actor,
      ).expect(200);
      expect(archived.body.data).toEqual([
        expect.objectContaining({
          enrollmentTarget,
          accessState: 'RESTRICTED',
          restrictionNotice: notice,
          organizationState: 'ARCHIVED',
        }),
      ]);
    } finally {
      restriction.mockRestore();
    }
  });

  it('publishes the exact organization operations in OpenAPI and retains CORS preflight', async () => {
    const document = await request(app.getHttpServer()).get('/api/v1/docs-json').expect(200);
    const operation =
      document.body.paths['/api/v1/learning/enrollments/{enrollmentTarget}/organization'];

    const organizationPath = '/api/v1/learning/enrollments/{enrollmentTarget}/organization';
    const lessonContentPath =
      '/api/v1/learning/enrollments/{enrollmentTarget}/lessons/{stableLessonId}/content';
    expect(
      Object.keys(document.body.paths)
        .filter((path: string) => path.startsWith('/api/v1/learning'))
        .sort(),
    ).toEqual(
      [
        '/api/v1/learning',
        '/api/v1/learning/courses/{courseId}/review',
        '/api/v1/learning/direct-free-acquisitions',
        '/api/v1/learning/enrollments/{enrollmentTarget}/curriculum',
        organizationPath,
        '/api/v1/learning/enrollments/{enrollmentTarget}/lessons/{stableLessonId}/progress',
        lessonContentPath,
      ].sort(),
    );
    expect(document.body.paths[lessonContentPath]).toEqual({ get: expect.any(Object) });
    expect(document.body.components.securitySchemes.preAuthSession).toMatchObject({
      type: 'apiKey',
      in: 'cookie',
      name: '__Host-session',
    });
    expect(operation).toEqual(expect.objectContaining({ put: expect.any(Object) }));
    expect(operation.put.security).toEqual([{ preAuthSession: [] }]);
    expect(operation.put.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'enrollmentTarget', in: 'path', required: true }),
        expect.objectContaining({ name: 'x-csrf-token', in: 'header', required: true }),
      ]),
    );
    expect(operation.put).toMatchObject({
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/SetEnrollmentOrganizationRequestDto' },
          },
        },
      },
    });
    expect(operation.put.responses).toMatchObject({
      '200': {
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/EnrollmentOrganizationResponseDto' },
          },
        },
      },
      '400': expect.any(Object),
      '401': expect.any(Object),
      '403': expect.any(Object),
      '404': expect.any(Object),
      '409': expect.any(Object),
      '500': expect.any(Object),
      '503': expect.any(Object),
    });
    expect(document.body.components.schemas.SetEnrollmentOrganizationRequestDto).toMatchObject({
      required: ['organizationState', 'expectedOrganizationVersion'],
      properties: {
        organizationState: { enum: ['ACTIVE', 'ARCHIVED'] },
        expectedOrganizationVersion: { pattern: '^(?:0|[1-9][0-9]{0,18})$' },
      },
    });
    expect(document.body.components.schemas.MyLearningItemResponseDto.properties).toMatchObject({
      organizationState: { enum: ['ACTIVE', 'ARCHIVED'] },
      archivedAt: { format: 'date-time', nullable: true },
      organizationVersion: { pattern: '^(?:0|[1-9][0-9]{0,18})$' },
    });
    const preflight = await request(app.getHttpServer())
      .options('/api/v1/learning/enrollments/00000000-0000-4000-8000-000000000000/organization')
      .set('Origin', 'http://localhost:4200')
      .set('Access-Control-Request-Method', 'PUT')
      .expect(204);
    expect(preflight.headers['access-control-allow-origin']).toBe('http://localhost:4200');
    expect(preflight.headers['access-control-allow-credentials']).toBe('true');
  });
});

function organizationPath(enrollmentTarget: string): string {
  return `/api/v1/learning/enrollments/${enrollmentTarget}/organization`;
}

interface EnrollmentTargetItem {
  readonly enrollmentTarget: string;
}

interface OrganizationClient {
  put(path: string): Test;
}

type OrganizationState = 'ACTIVE' | 'ARCHIVED';

function organizationRequest(
  client: OrganizationClient,
  actor: LearningActor,
  enrollmentTarget: string,
  organizationState: OrganizationState,
  expectedOrganizationVersion: string,
): Test {
  return withIdentity(client.put(organizationPath(enrollmentTarget)), actor).send({
    organizationState,
    expectedOrganizationVersion,
  });
}

async function grant(source: DataSource, input: FixtureCapture): Promise<string> {
  const result = await source.transaction((manager) =>
    LearningCapturedAcquisitionScopeFactory.withManager({
      manager,
    }).scope.grantCapturedAcquisition.grantCapturedAcquisition(input),
  );
  if (result.outcome !== 'CREATED') throw new Error('Expected a created Learning enrollment.');
  return result.enrollmentId;
}
