import { randomBytes, randomUUID } from 'node:crypto';

import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import request from 'supertest';
import { DataSource, type QueryRunner } from 'typeorm';

import { AppModule } from '../../src/app.module';
import { configureApplication } from '../../src/main';
import type { CatalogLearningScopedPorts } from '../../src/modules/catalog/application/interfaces/catalog-learning-scoped-ports';
import type { CatalogLearningListSnapshotPort } from '../../src/modules/catalog/application/interfaces/catalog-learning-snapshot.port';
import { TypeOrmCatalogLearningSnapshotFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-learning-snapshot.factory';
import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import {
  InvalidRevokeAcquisitionAccessInput,
  REVOKE_ACQUISITION_ACCESS_PORT,
  type RevokeAcquisitionAccessPort,
} from '../../src/modules/learning/application/contracts/revoke-acquisition.contracts';
import { LearningCapturedAcquisitionScopeFactory } from '../../src/modules/learning/infrastructure/persistence/learning-captured-acquisition-scope.factory';
import { allocateLoopbackPort } from '../fixtures/catalog-publication-lock.fixture';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  IsolatedPostgresRun,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';
import {
  afterRunnerQuery,
  authenticateLearningActor,
  awaitTestLatch,
  beforeRunnerQuery,
  captureFor,
  curriculumPath,
  databaseSchema,
  type FixtureCapture,
  type FixtureLesson,
  LEARNING_ORIGIN,
  progressPath,
  publishInitialFixture,
  publishLaterFixture,
  restrictLearningCourse,
  testLatch,
  unrecordedAcquiredFixture,
  withIdentity,
} from './learning.fixture';
import {
  COURSE_LOCK,
  ownedAttemptRunners,
  queryRecords,
  statementsForAttempt,
  traceLearningStatements,
} from './my-learning-batch.fixture';

const OWNED_PAGE_SQL =
  /^select\b[\s\S]*\bfrom\s+[a-z0-9_.]*learning_enrollments\b[\s\S]*\border by\b/u;

describe('Learning HTTP contract', () => {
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
    await app?.close();
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await run?.cleanup();
  });

  it('control: boots the production application against PostgreSQL 18.4 and serves Hello', async () => {
    await expect(app.get(DataSource).query('SHOW server_version_num')).resolves.toEqual([
      { server_version_num: '180004' },
    ]);
    await request(app.getHttpServer())
      .get('/api/v1/hello')
      .expect(200, { data: { message: 'Hello World!' } });
  });

  it('control: returns the authentication problem on the existing private Identity route', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .expect(401)
      .expect('Content-Type', /application\/problem\+json/u);

    expect(response.body).toMatchObject({ status: 401, code: 'AUTHENTICATION_REQUIRED' });
  });

  it('LAP-AC-04/06: protects My Learning with the shared authentication problem', async () => {
    const response = await request(app.getHttpServer()).get('/api/v1/learning');

    expect(response.status).toBe(401);
    expect(response.type).toBe('application/problem+json');
    expect(response.body).toMatchObject({ status: 401, code: 'AUTHENTICATION_REQUIRED' });
  });

  it('LAP-AC-01: authorizes selected stable membership for an ACTIVE buyer only', async () => {
    const source = app.get(DataSource);
    const owner = await authenticateLearningActor(app, source);
    const foreign = await authenticateLearningActor(app, source);
    const blocked = lesson('Same title', 0);
    const allowed = lesson('Same title', 1);
    const course = await publishInitialFixture(source, [blocked, allowed]);
    const capture = captureFor(owner.id, course);
    const target = await grant(source, capture);
    const client = request(app.getHttpServer());
    const allowedPath = progressPath(target, allowed.id);
    const blockedPath = progressPath(target, blocked.id);
    const pendingPaymentWithoutEnrollment = randomUUID();

    await withIdentity(client.get(curriculumPath(target)), owner)
      .expect(200)
      .expect({
        data: {
          enrollmentTarget: target,
          courseId: course.id,
          acquiredCourseRevisionId: course.revisionId,
          authorizedContentRevisionId: course.revisionId,
          lessons: [lessonResponse(blocked), lessonResponse(allowed)],
        },
      });
    await withIdentity(client.get(allowedPath), owner).expect(200, {
      data: { enrollmentTarget: target, stableLessonId: allowed.id, completedAt: null },
    });

    for (const [actor, missingTarget] of [
      [foreign, target],
      [owner, capture.acquisitionId],
      [owner, pendingPaymentWithoutEnrollment],
      [owner, randomUUID()],
    ] as const) {
      const hiddenPath = progressPath(missingTarget, allowed.id);
      for (const method of ['get', 'put'] as const) {
        const denied = withIdentity(client[method](hiddenPath), actor);
        if (method === 'put') denied.send({ completed: true });
        const response = await denied.expect(404);
        expect(response.body.code).toBe('LEARNING_TARGET_NOT_FOUND');
      }
    }
    const nonmember = await withIdentity(client.put(progressPath(target, randomUUID())), owner)
      .send({ completed: true })
      .expect(404);
    expect(nonmember.body.code).toBe('LESSON_NOT_AVAILABLE');

    await source.transaction((manager) => restrictLearningCourse(manager, course, [blocked.id]));
    const partial = await withIdentity(client.get(curriculumPath(target)), owner).expect(200);
    expect(partial.body.data.lessons).toEqual([lessonResponse(allowed)]);
    const restricted = await withIdentity(client.put(blockedPath), owner)
      .send({ completed: true })
      .expect(403);
    expect(restricted.body.code).toBe('LEARNING_ACCESS_DENIED');
    const accepted = await withIdentity(client.put(allowedPath), owner)
      .send({ completed: true })
      .expect(200);
    expect(accepted.body.data.completedAt).toEqual(expect.any(String));
    const persisted = await readProgress(source, course.revisionId);
    expect(persisted).toEqual([
      { learner: owner.id, lesson: allowed.id, completed: expect.any(Date) },
    ]);

    await source.transaction((manager) =>
      restrictLearningCourse(manager, { ...course, version: course.version + 1 }),
    );
    await withIdentity(client.get(curriculumPath(target)), owner).expect(403);
    const whole = await withIdentity(client.put(allowedPath), owner)
      .send({ completed: false })
      .expect(403);
    expect(whole.body.code).toBe('LEARNING_ACCESS_DENIED');
    await expect(readProgress(source, course.revisionId)).resolves.toEqual(persisted);
  });

  it.each(['MINOR', 'ADDITIVE', 'SUBSTANTIAL'] as const)(
    'LAP-AC-02: keeps the acquired key for published %s and permits only MINOR advancement',
    async (kind) => {
      const source = app.get(DataSource);
      const actor = await authenticateLearningActor(app, source);
      const first = lesson('Retained', 0);
      const second = lesson('Second', 1);
      const initial = await publishInitialFixture(source, [first, second]);
      const initialTarget = await grant(source, captureFor(actor.id, initial));
      const renamed = { ...first, title: 'Renamed', order: 1 };
      const reordered = { ...second, order: 0 };
      const newerOnly = lesson('Retained', 2);
      const newer = await publishLaterFixture(source, initial, kind, [
        reordered,
        renamed,
        newerOnly,
      ]);
      const newerTarget = await grant(source, captureFor(actor.id, newer));
      const client = request(app.getHttpServer());
      const historical = await withIdentity(
        client.get(curriculumPath(initialTarget)),
        actor,
      ).expect(200);
      expect(historical.body.data).toMatchObject({
        acquiredCourseRevisionId: initial.revisionId,
        authorizedContentRevisionId: kind === 'MINOR' ? newer.revisionId : initial.revisionId,
        lessons:
          kind === 'MINOR'
            ? [lessonResponse(reordered), lessonResponse(renamed), lessonResponse(newerOnly)]
            : [lessonResponse(first), lessonResponse(second)],
      });
      if (kind !== 'MINOR') {
        await source.transaction((manager) =>
          restrictLearningCourse(manager, newer, [newerOnly.id]),
        );
        const applicable = await withIdentity(
          client.get(curriculumPath(initialTarget)),
          actor,
        ).expect(200);
        expect(applicable.body.data.lessons).toEqual([
          lessonResponse(first),
          lessonResponse(second),
        ]);
      }
      await source.query(
        `UPDATE ${databaseSchema(source)}.catalog_courses
            SET current_published_revision_id = NULL WHERE id = $1`,
        [initial.id],
      );
      const noPointer = await withIdentity(client.get(curriculumPath(initialTarget)), actor).expect(
        200,
      );
      expect(noPointer.body.data.authorizedContentRevisionId).toBe(initial.revisionId);
      const acquired = await withIdentity(client.get(curriculumPath(newerTarget)), actor).expect(
        200,
      );
      expect(acquired.body.data).toMatchObject({
        acquiredCourseRevisionId: newer.revisionId,
        authorizedContentRevisionId: newer.revisionId,
      });
    },
  );

  it('LAP-AC-03: shares completion only within the immutable acquired revision', async () => {
    const source = app.get(DataSource);
    const actor = await authenticateLearningActor(app, source);
    const foreign = await authenticateLearningActor(app, source);
    const member = lesson('Lesson', 0);
    const initial = await publishInitialFixture(source, [member]);
    const first = captureFor(actor.id, initial);
    const originalTarget = await grant(source, first);
    const client = request(app.getHttpServer());
    const firstPath = progressPath(originalTarget, member.id);
    const completed = await withIdentity(client.put(firstPath), actor)
      .send({ completed: true })
      .expect(200);
    const timestamp = completed.body.data.completedAt as string;
    expect(new Date(timestamp).toISOString()).toBe(timestamp);
    const provenance = {
      acquisitionId: first.acquisitionId,
      revokedAt: '2026-12-12T00:01:00.456Z',
      sourceOrderId: first.capturedOrderId,
      sourceEventId: randomUUID(),
    };
    const revoke = app.get<RevokeAcquisitionAccessPort>(REVOKE_ACQUISITION_ACCESS_PORT);
    for (const invalid of [
      null,
      {
        acquisitionId: first.acquisitionId,
        revokedAt: provenance.revokedAt,
        sourceOrderId: provenance.sourceOrderId,
      },
      { ...provenance, sourceOrderId: null },
      { ...provenance, revokedAt: '2026-02-30T00:01:00.456Z' },
      { ...provenance, sourceEventId: 'not-a-uuid' },
      { ...provenance, actorId: actor.id },
      { ...provenance, providerBody: 'synthetic-sensitive-revoke-marker' },
    ]) {
      await expect(revoke.revokeAcquisitionAccess(invalid)).rejects.toBeInstanceOf(
        InvalidRevokeAcquisitionAccessInput,
      );
    }
    const stillActive = await withIdentity(client.get(firstPath), actor).expect(200);
    expect(stillActive.body.data.completedAt).toBe(timestamp);
    await expect(revoke.revokeAcquisitionAccess(provenance)).resolves.toEqual({
      enrollmentId: originalTarget,
      outcome: 'REVOKED',
    });
    await expect(revoke.revokeAcquisitionAccess(provenance)).resolves.toEqual({
      enrollmentId: originalTarget,
      outcome: 'ALREADY_REVOKED',
    });
    await expect(
      revoke.revokeAcquisitionAccess({ ...provenance, sourceEventId: randomUUID() }),
    ).resolves.toEqual({ enrollmentId: null, outcome: 'ACQUISITION_REVOCATION_CONFLICT' });
    await expect(
      revoke.revokeAcquisitionAccess({ ...provenance, acquisitionId: randomUUID() }),
    ).resolves.toEqual({ enrollmentId: null, outcome: 'NOT_FOUND' });
    const afterRevoke = await withIdentity(client.put(firstPath), actor)
      .send({ completed: false })
      .expect(404);
    expect(afterRevoke.body.code).toBe('LEARNING_TARGET_NOT_FOUND');
    const sameRevision = await grant(source, captureFor(actor.id, initial));
    const otherLearner = await grant(source, captureFor(foreign.id, initial));
    const later = await publishLaterFixture(source, initial, 'ADDITIVE', [member]);
    const otherRevision = await grant(source, captureFor(actor.id, later));
    expect(sameRevision).not.toBe(originalTarget);
    for (const [session, target, expected] of [
      [actor, sameRevision, timestamp],
      [foreign, otherLearner, null],
      [actor, otherRevision, null],
    ] as const) {
      await withIdentity(client.get(progressPath(target, member.id)), session).expect(200, {
        data: { enrollmentTarget: target, stableLessonId: member.id, completedAt: expected },
      });
    }
    await withIdentity(client.put(progressPath(sameRevision, member.id)), actor)
      .send({ completed: false })
      .expect(200, {
        data: { enrollmentTarget: sameRevision, stableLessonId: member.id, completedAt: null },
      });
    await expect(readProgress(source, initial.revisionId)).resolves.toEqual([
      { learner: actor.id, lesson: member.id, completed: null },
    ]);
    await expect(readProgress(source, later.revisionId)).resolves.toEqual([]);
    await expect(
      source.query(
        `SELECT status, revoked_at, revocation_source_order_id, revocation_source_event_id
       FROM ${databaseSchema(source)}.learning_enrollments WHERE enrollment_id = $1`,
        [originalTarget],
      ),
    ).resolves.toEqual([
      {
        status: 'REVOKED',
        revoked_at: new Date(provenance.revokedAt),
        revocation_source_order_id: provenance.sourceOrderId,
        revocation_source_event_id: provenance.sourceEventId,
      },
    ]);
  });

  it('LAP-AC-04: paginates owned history and reads reason only after the owned ACTIVE lock', async () => {
    const source = app.get(DataSource);
    const actor = await authenticateLearningActor(app, source);
    const foreign = await authenticateLearningActor(app, source);
    const member = lesson('One', 0);
    const course = await publishInitialFixture(source, [member]);
    const newest = await grant(source, captureFor(actor.id, course));
    const firstTie = await grant(source, captureFor(actor.id, course));
    const secondTie = await grant(source, captureFor(actor.id, course));
    const revokedCapture = captureFor(actor.id, course);
    const revoked = await grant(source, revokedCapture);
    const foreignTarget = await grant(source, captureFor(foreign.id, course));
    const revoke = app.get<RevokeAcquisitionAccessPort>(REVOKE_ACQUISITION_ACCESS_PORT);
    await revoke.revokeAcquisitionAccess({
      acquisitionId: revokedCapture.acquisitionId,
      revokedAt: '2026-12-12T00:01:00.456Z',
      sourceOrderId: randomUUID(),
      sourceEventId: randomUUID(),
    });
    const table = `${databaseSchema(source)}.learning_enrollments`;
    await source.query(
      `UPDATE ${table} SET updated_at = $2 WHERE enrollment_id = ANY($1::uuid[])`,
      [[firstTie, secondTie, foreignTarget, revoked], '2026-12-12T00:02:00.000Z'],
    );
    await source.query(`UPDATE ${table} SET updated_at = $2 WHERE enrollment_id = $1`, [
      newest,
      '2026-12-12T00:03:00.000Z',
    ]);
    const effective = await publishLaterFixture(source, course, 'MINOR', [member]);
    await source.transaction((manager) => restrictLearningCourse(manager, effective));
    const client = request(app.getHttpServer());
    const separate = await withIdentity(client.get('/api/v1/learning'), foreign).expect(200);
    expect(separate.body.data).toMatchObject([{ enrollmentTarget: foreignTarget }]);

    const approvedReason = 'Synthetic Catalog buyer-safe notice';
    const realFactory = TypeOrmCatalogLearningSnapshotFactory.withManager.bind(
      TypeOrmCatalogLearningSnapshotFactory,
    );
    const requests: string[] = [];
    const snapshots: string[] = [];
    const activeTargets = [newest, ...[firstTie, secondTie].sort().reverse()];
    const spy = jest
      .spyOn(TypeOrmCatalogLearningSnapshotFactory, 'withManager')
      .mockImplementation((manager) => {
        const ports = realFactory(manager);
        const runner = manager.queryRunner;
        if (runner === undefined) throw new Error('Expected scoped Catalog manager.');
        const completedLocks: (readonly unknown[])[] = [];
        afterRunnerQuery(runner, (sql, params) => {
          if (/learning_enrollments[\s\S]*for update/u.test(sql)) completedLocks.push(params);
        });
        return {
          ...observeCatalogListSnapshots(ports, (resolver) => ({
            resolve: async (input) => {
              snapshots.push(input.acquiredCourseRevisionId);
              return resolver.resolve(input);
            },
          })),
          restriction: {
            resolve: async (input) => {
              const expectedTarget = activeTargets[requests.length];
              expect(expectedTarget).toBeDefined();
              expect(manager.queryRunner?.isTransactionActive).toBe(true);
              expect(
                completedLocks.some(
                  (params) => params.includes(actor.id) && params.includes(expectedTarget),
                ),
              ).toBe(true);
              expect(input).toEqual({ actorId: actor.id, courseId: course.id });
              const original = await ports.restriction.resolve(input);
              expect(original).toEqual({ restricted: true, publicReason: null });
              requests.push(input.actorId);
              return { ...original, publicReason: approvedReason };
            },
          },
        };
      });
    try {
      const first = await withIdentity(client.get('/api/v1/learning?page=1&limit=2'), actor).expect(
        200,
      );
      const second = await withIdentity(
        client.get('/api/v1/learning?page=2&limit=2'),
        actor,
      ).expect(200);
      const ordered = [newest, ...[firstTie, secondTie, revoked].sort().reverse()];
      const items = [...first.body.data, ...second.body.data] as readonly LearningListItem[];
      expect(items.map((item) => item.enrollmentTarget)).toEqual(ordered);
      expect(first.body.meta).toEqual({
        currentPage: 1,
        itemsPerPage: 2,
        totalItems: 4,
        totalPages: 2,
      });
      expect(second.body.meta).toEqual({
        currentPage: 2,
        itemsPerPage: 2,
        totalItems: 4,
        totalPages: 2,
      });
      expect(first.body.links.next).toContain('page=2');
      expect(second.body.links.previous).toContain('page=1');
      const anonymous = await client.get('/api/v1/learning').expect(401);
      expect(anonymous.body).not.toHaveProperty('data');
      expect(items.find((item) => item.enrollmentTarget === revoked)).toEqual({
        enrollmentTarget: revoked,
        courseId: course.id,
        acquiredCourseRevisionId: course.revisionId,
        authorizedContentRevisionId: course.revisionId,
        accessState: 'REVOKED',
        restrictionNotice: null,
        updatedAt: '2026-12-12T00:02:00.000Z',
      });
      expect(requests).toEqual([actor.id, actor.id, actor.id]);
      expect(snapshots).toEqual([course.revisionId, course.revisionId, course.revisionId]);
      await withIdentity(client.get(curriculumPath(revoked)), actor).expect(404);
      const revokedProgress = await withIdentity(
        client.put(progressPath(revoked, member.id)),
        actor,
      )
        .send({ completed: true })
        .expect(404);
      expect(revokedProgress.body.code).toBe('LEARNING_TARGET_NOT_FOUND');
      expect(requests).toEqual([actor.id, actor.id, actor.id]);
      for (const item of items.filter((item) => item.enrollmentTarget !== revoked)) {
        expect(item).toEqual({
          enrollmentTarget: item.enrollmentTarget,
          courseId: course.id,
          acquiredCourseRevisionId: course.revisionId,
          authorizedContentRevisionId: effective.revisionId,
          accessState: 'RESTRICTED',
          restrictionNotice: approvedReason,
          updatedAt: expect.any(String),
        });
      }
      expect(JSON.stringify(items)).not.toContain(course.ownerId);
      expect(JSON.stringify(items)).not.toContain(revokedCapture.capturedOrderId);
      expect(JSON.stringify(items)).not.toMatch(/reporter|moderator|SIGNIFICANT_ERROR/u);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    {
      name: 'reselects My Learning when a concurrent revoke moves the selected row to another page',
      staleAgain: false,
    },
    {
      name: 'fails safely without a third transaction when My Learning is stale twice',
      staleAgain: true,
    },
  ])('PR33 R1: $name', async ({ staleAgain }) => {
    const source = app.get(DataSource);
    const actor = await authenticateLearningActor(app, source);
    const course = await publishInitialFixture(source, [lesson('Concurrent history', 0)]);
    const firstCapture = captureFor(actor.id, course);
    const first = await grant(source, firstCapture);
    const movingCapture = captureFor(actor.id, course);
    const moving = await grant(source, movingCapture);
    const firstTime = '2001-01-02T00:00:00.000Z';
    const previousTime = '2001-01-01T00:00:00.000Z';
    const table = `${databaseSchema(source)}.learning_enrollments`;
    await source.query(`UPDATE ${table} SET updated_at = $2 WHERE enrollment_id = $1`, [
      first,
      firstTime,
    ]);
    await source.query(`UPDATE ${table} SET updated_at = $2 WHERE enrollment_id = $1`, [
      moving,
      previousTime,
    ]);

    const gate = testLatch();
    const retryGate = testLatch();
    const timeline: PageSqlEvent[] = [];
    const pages: QueryRunner[] = [];
    const realRunner = source.createQueryRunner.bind(source);
    const trace = jest.spyOn(source, 'createQueryRunner').mockImplementation((mode) => {
      const runner = realRunner(mode);
      afterRunnerQuery(runner, async (sql, args) => {
        timeline.push({ runner, sql });
        if (OWNED_PAGE_SQL.test(sql) && args.includes(actor.id)) {
          pages.push(runner);
          if (pages.length === 1) await gate.pause();
          if (pages.length === 2 && staleAgain) await retryGate.pause();
        }
      });
      return runner;
    });
    const client = request(app.getHttpServer());
    const response = Promise.resolve(
      withIdentity(client.get('/api/v1/learning?page=2&limit=1'), actor),
    );
    void response.catch(() => undefined);
    try {
      await awaitTestLatch(gate, response);
      const oldPageRunner = pages[0];
      if (oldPageRunner === undefined)
        throw new Error('Expected the original SQL page-read transaction.');
      expect(oldPageRunner.isTransactionActive).toBe(true);
      expect(
        timeline.some(
          (entry) =>
            entry.runner === oldPageRunner &&
            /learning_enrollments[\s\S]*for update/u.test(entry.sql),
        ),
      ).toBe(false);
      const revoke = app.get<RevokeAcquisitionAccessPort>(REVOKE_ACQUISITION_ACCESS_PORT);
      await expect(
        revoke.revokeAcquisitionAccess({
          acquisitionId: movingCapture.acquisitionId,
          revokedAt: '2026-12-12T00:01:00.456Z',
          sourceOrderId: movingCapture.capturedOrderId,
          sourceEventId: randomUUID(),
        }),
      ).resolves.toEqual({ enrollmentId: moving, outcome: 'REVOKED' });
      const current: readonly { updated_at: Date; status: string }[] = await source.query(
        `SELECT updated_at, status FROM ${table} WHERE enrollment_id = $1`,
        [moving],
      );
      const currentTime = current[0]?.updated_at.toISOString();
      expect(current[0]?.status).toBe('REVOKED');
      expect(currentTime).not.toBe(previousTime);
      expect(current[0]?.updated_at.getTime()).toBeGreaterThan(new Date(firstTime).getTime());

      gate.release();
      if (staleAgain) {
        await awaitTestLatch(retryGate, response);
        await expect(
          revoke.revokeAcquisitionAccess({
            acquisitionId: firstCapture.acquisitionId,
            revokedAt: '2026-12-12T00:01:10.456Z',
            sourceOrderId: firstCapture.capturedOrderId,
            sourceEventId: randomUUID(),
          }),
        ).resolves.toEqual({ enrollmentId: first, outcome: 'REVOKED' });
        retryGate.release();
      }
      const secondPage = await response;
      if (staleAgain) {
        expect(secondPage.status).toBe(500);
        expect(secondPage.type).toBe('application/problem+json');
        expect(secondPage.body).toEqual({
          type: 'about:blank',
          title: 'Internal Server Error',
          status: 500,
          detail: 'An unexpected error occurred.',
          code: 'INTERNAL_ERROR',
          requestId: expect.any(String),
        });
      } else {
        expect(secondPage.status).toBe(200);
        expect(secondPage.body.data).toEqual([
          {
            enrollmentTarget: first,
            courseId: course.id,
            acquiredCourseRevisionId: course.revisionId,
            authorizedContentRevisionId: course.revisionId,
            accessState: 'AVAILABLE',
            restrictionNotice: null,
            updatedAt: firstTime,
          },
        ]);
        expect(secondPage.body.meta).toEqual({
          currentPage: 2,
          itemsPerPage: 1,
          totalItems: 2,
          totalPages: 2,
        });
      }
      expect(pages).toHaveLength(2);
      const newPageRunner = pages[1];
      expect(newPageRunner).not.toBe(oldPageRunner);
      expect(oldPageRunner.isReleased).toBe(true);
      const oldEnd = timeline.findIndex(
        (entry) => entry.runner === oldPageRunner && /^(?:commit|rollback)\b/u.test(entry.sql),
      );
      const newBegin = timeline.findIndex(
        (entry) => entry.runner === newPageRunner && /^start transaction\b/u.test(entry.sql),
      );
      expect(oldEnd).toBeGreaterThanOrEqual(0);
      expect(newBegin).toBeGreaterThan(oldEnd);
      if (staleAgain) return;
      const firstPage = await withIdentity(
        client.get('/api/v1/learning?page=1&limit=1'),
        actor,
      ).expect(200);
      expect(firstPage.body.data).toEqual([
        {
          enrollmentTarget: moving,
          courseId: course.id,
          acquiredCourseRevisionId: course.revisionId,
          authorizedContentRevisionId: course.revisionId,
          accessState: 'REVOKED',
          restrictionNotice: null,
          updatedAt: currentTime,
        },
      ]);
    } finally {
      gate.release();
      retryGate.release();
      await response.catch(() => undefined);
      trace.mockRestore();
    }
  });

  it('LAP-AC-04 G9: fails the entire page when actual Catalog cannot resolve one ACTIVE row', async () => {
    const source = app.get(DataSource);
    const actor = await authenticateLearningActor(app, source);
    const first = await publishInitialFixture(source, [lesson('Available', 0)]);
    const second = await publishInitialFixture(source, [lesson('Other', 0)]);
    const [healthy, recorded] = first.id < second.id ? [first, second] : [second, first];
    const unresolved = await unrecordedAcquiredFixture(source, recorded);
    const healthyTarget = await grant(source, captureFor(actor.id, healthy));
    const unresolvedTarget = await grant(source, captureFor(actor.id, unresolved));
    await source.query(
      `UPDATE ${databaseSchema(source)}.learning_enrollments
       SET updated_at = $2 WHERE enrollment_id = $1`,
      [healthyTarget, '2026-12-12T00:03:00.000Z'],
    );
    await source.query(
      `UPDATE ${databaseSchema(source)}.learning_enrollments
       SET updated_at = $2 WHERE enrollment_id = $1`,
      [unresolvedTarget, '2026-12-12T00:02:00.000Z'],
    );
    const observations: SnapshotObservation[] = [];
    const listRunners: QueryRunner[] = [];
    const createRunner = source.createQueryRunner.bind(source);
    const listTrace = jest.spyOn(source, 'createQueryRunner').mockImplementation((mode) => {
      const runner = createRunner(mode);
      afterRunnerQuery(runner, (sql, args) => {
        if (OWNED_PAGE_SQL.test(sql) && args.includes(actor.id)) listRunners.push(runner);
      });
      return runner;
    });
    const reason = jest.fn(() => {
      throw new Error('Should not read a buyer reason for the unresolved row.');
    });
    const actualFactory = TypeOrmCatalogLearningSnapshotFactory.withManager.bind(
      TypeOrmCatalogLearningSnapshotFactory,
    );
    const catalog = jest
      .spyOn(TypeOrmCatalogLearningSnapshotFactory, 'withManager')
      .mockImplementation((manager) => {
        const ports = actualFactory(manager);
        return {
          ...observeCatalogListSnapshots(ports, (resolver) => ({
            resolve: async (input) => {
              const snapshot = await resolver.resolve(input);
              observations.push({
                acquiredId: input.acquiredCourseRevisionId,
                selectedId: snapshot?.authorizedContentRevisionId ?? null,
              });
              return snapshot;
            },
          })),
          restriction: { resolve: reason },
        };
      });
    try {
      const client = request(app.getHttpServer());
      const error = await withIdentity(client.get('/api/v1/learning?limit=2'), actor)
        .expect('Content-Type', /application\/problem\+json/u)
        .expect(500);
      expect(observations).toEqual([
        { acquiredId: healthy.revisionId, selectedId: healthy.revisionId },
        { acquiredId: unresolved.revisionId, selectedId: null },
      ]);
      expect(reason).not.toHaveBeenCalled();
      expect(listRunners).toHaveLength(1);
      expect(listRunners[0]?.isReleased).toBe(true);
      expect(error.body).toEqual({
        type: 'about:blank',
        title: 'Internal Server Error',
        status: 500,
        detail: 'An unexpected error occurred.',
        code: 'INTERNAL_ERROR',
        requestId: expect.any(String),
      });
      expect(error.headers['x-request-id']).toBe(error.body.requestId);
      const body = JSON.stringify(error.body);
      for (const id of [
        actor.id,
        healthyTarget,
        unresolvedTarget,
        healthy.id,
        unresolved.id,
        unresolved.revisionId,
      ]) {
        expect(body).not.toContain(id);
      }
    } finally {
      catalog.mockRestore();
      listTrace.mockRestore();
    }
  });

  it('LAP-AC-04 G9: a verified acquired snapshot with an absent published pointer still projects AVAILABLE', async () => {
    const source = app.get(DataSource);
    const actor = await authenticateLearningActor(app, source);
    const course = await publishInitialFixture(source, [lesson('Historically published', 0)]);
    const target = await grant(source, captureFor(actor.id, course));
    await source.query(
      `UPDATE ${databaseSchema(source)}.catalog_courses
      SET current_published_revision_id = NULL WHERE id = $1`,
      [course.id],
    );
    const trace = traceLearningStatements(source);
    try {
      const response = await withIdentity(
        request(app.getHttpServer()).get('/api/v1/learning'),
        actor,
      ).expect(200);
      const attempts = ownedAttemptRunners(trace, actor.id);
      expect(attempts).toHaveLength(1);
      const courseLocks = statementsForAttempt(trace, attempts[0]).filter(
        ({ sql, parameters }) => COURSE_LOCK.test(sql) && parameters.includes(course.id),
      );
      const observed = courseLocks.flatMap(({ result }) =>
        queryRecords(result).map((row) => {
          if (typeof row === 'object' && row !== null) {
            if ('currentPublishedRevisionId' in row) return row.currentPublishedRevisionId;
            if ('CourseEntity_current_published_revision_id' in row)
              return row.CourseEntity_current_published_revision_id;
          }
          throw new Error('Expected the locked Course publication pointer.');
        }),
      );
      expect(observed).toEqual([null]);
      expect(response.body).toEqual({
        data: [
          {
            enrollmentTarget: target,
            courseId: course.id,
            acquiredCourseRevisionId: course.revisionId,
            authorizedContentRevisionId: course.revisionId,
            accessState: 'AVAILABLE',
            restrictionNotice: null,
            updatedAt: expect.any(String),
          },
        ],
        meta: { currentPage: 1, itemsPerPage: 20, totalItems: 1, totalPages: 1 },
        links: expect.objectContaining({ current: expect.stringContaining('/api/v1/learning') }),
      });
    } finally {
      trace.restore();
    }
  });

  it('LAP-AC-06: validates named HTTP inputs and publishes exactly the Learning wire operations', async () => {
    const source = app.get(DataSource);
    const actor = await authenticateLearningActor(app, source);
    const member = lesson('One', 0);
    const course = await publishInitialFixture(source, [member]);
    const target = await grant(source, captureFor(actor.id, course));
    const client = request(app.getHttpServer());
    const progress = progressPath(target, member.id);
    const invalid = [
      () => withIdentity(client.get(curriculumPath('bad-id')), actor),
      () => withIdentity(client.get(progressPath(target, 'bad-lesson')), actor),
      ...[
        'page=0',
        'page=1.5',
        'limit=51',
        'limit=0',
        'filter.status=ACTIVE',
        'sortBy=id:ASC',
        'search=abc',
      ].map((query) => () => withIdentity(client.get(`/api/v1/learning?${query}`), actor)),
      ...[
        {},
        { completed: null },
        { completed: 'false' },
        ...[
          'actorId',
          'ownerId',
          'status',
          'acquiredCourseRevisionId',
          'restriction',
          'completedAt',
          'stableLessonId',
        ].map((field) => ({ completed: true, [field]: 'SYNTHETIC_PRIVATE_MARKER' })),
      ].map((body) => () => withIdentity(client.put(progress), actor).send(body)),
    ];
    for (const operation of invalid) {
      const response = await operation()
        .expect(400)
        .expect('Content-Type', /application\/problem\+json/u);
      expect(response.body).toMatchObject({
        status: 400,
        code: 'REQUEST_INVALID',
        requestId: expect.any(String),
      });
      expect(JSON.stringify(response.body)).not.toContain('SYNTHETIC_PRIVATE_MARKER');
    }
    for (const origin of [LEARNING_ORIGIN, null, 'https://untrusted.example.test']) {
      const denied = client.put(progress).set('Cookie', actor.cookie);
      if (origin !== null) denied.set('Origin', origin);
      if (origin !== LEARNING_ORIGIN) denied.set('X-CSRF-Token', actor.csrf);
      const csrf = await denied.send({ completed: true }).expect(403);
      expect(csrf.body.code).toBe('CSRF_INVALID');
    }
    const unauthenticated = await client
      .put(progress)
      .set('Origin', LEARNING_ORIGIN)
      .send({ completed: true })
      .expect(401);
    expect(unauthenticated.body.code).toBe('AUTHENTICATION_REQUIRED');
    await expect(readProgress(source, course.revisionId)).resolves.toEqual([]);
    const list = await withIdentity(client.get('/api/v1/learning'), actor).expect(200);
    expect(list.body.meta).toEqual({
      currentPage: 1,
      itemsPerPage: 20,
      totalItems: 1,
      totalPages: 1,
    });
    expect(Object.keys(list.body).sort()).toEqual(['data', 'links', 'meta']);

    const doc = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().setTitle('Learning').build(),
    );
    const paths = Object.fromEntries(
      Object.entries(doc.paths).filter(([path]) => path.startsWith('/api/v1/learning')),
    );
    const curriculum = '/api/v1/learning/enrollments/{enrollmentTarget}/curriculum';
    const lessonProgress =
      '/api/v1/learning/enrollments/{enrollmentTarget}/lessons/{stableLessonId}/progress';
    const lessonContent =
      '/api/v1/learning/enrollments/{enrollmentTarget}/lessons/{stableLessonId}/content';
    const courseReview = '/api/v1/learning/courses/{courseId}/review';
    const directFree = '/api/v1/learning/direct-free-acquisitions';
    const organization = '/api/v1/learning/enrollments/{enrollmentTarget}/organization';
    expect(Object.keys(paths).sort()).toEqual(
      [
        '/api/v1/learning',
        curriculum,
        lessonProgress,
        lessonContent,
        courseReview,
        directFree,
        organization,
      ].sort(),
    );
    const methods = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);
    const operations = Object.entries(paths).flatMap(([path, pathItem]) =>
      Object.keys(pathItem ?? {})
        .filter((method) => methods.has(method))
        .map((method) => `${method} ${path}`),
    );
    expect(operations.sort()).toEqual(
      [
        'get /api/v1/learning',
        `get ${curriculum}`,
        `get ${lessonProgress}`,
        `put ${lessonProgress}`,
        `get ${lessonContent}`,
        `get ${courseReview}`,
        `put ${courseReview}`,
        `post ${directFree}`,
        `put ${organization}`,
      ].sort(),
    );
    for (const operation of [
      paths['/api/v1/learning']?.get,
      paths[curriculum]?.get,
      paths[lessonProgress]?.get,
      paths[lessonProgress]?.put,
    ]) {
      expect(operation).toMatchObject({
        security: expect.any(Array),
        responses: {
          '200': {
            content: {
              'application/json': {
                schema: { $ref: expect.stringContaining('#/components/schemas/') },
              },
            },
          },
          '401': { description: expect.any(String) },
        },
      });
    }
    expect(paths[lessonProgress]?.put).toMatchObject({
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/SetLessonProgressRequestDto' },
          },
        },
      },
    });

    const protectedContent = paths[lessonContent]?.get;
    const binaryFormats = {
      'application/pdf': { schema: { type: 'string', format: 'binary' } },
      'video/mp4': { schema: { type: 'string', format: 'binary' } },
    };
    const privateNoStore = { schema: { type: 'string', example: 'private, no-store' } };
    expect(protectedContent).toMatchObject({
      security: [{ preAuthSession: [] }],
      parameters: expect.arrayContaining([
        expect.objectContaining({
          name: 'enrollmentTarget',
          in: 'path',
          required: true,
          schema: { type: 'string', format: 'uuid' },
        }),
        expect.objectContaining({
          name: 'stableLessonId',
          in: 'path',
          required: true,
          schema: { type: 'string', format: 'uuid' },
        }),
        expect.objectContaining({ name: 'Range', in: 'header', required: false }),
      ]),
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ProtectedLessonTextResponseDto' },
            },
            ...binaryFormats,
          },
          headers: { 'Cache-Control': privateNoStore },
        },
        '206': {
          content: binaryFormats,
          headers: {
            'Cache-Control': privateNoStore,
            'Content-Range': { required: true, schema: { type: 'string' } },
          },
        },
      },
    });
    expect(protectedContent?.requestBody).toBeUndefined();
    expect(protectedContent?.responses['200']).not.toHaveProperty(['headers', 'Content-Range']);
    expect(protectedContent?.responses['206']).not.toHaveProperty(['content', 'application/json']);
    for (const status of ['400', '401', '403', '404', '416', '500', '503']) {
      expect(protectedContent?.responses[status]).toMatchObject({
        content: {
          'application/problem+json': {
            schema: { $ref: '#/components/schemas/ProblemDetailsDto' },
          },
        },
      });
    }
  });

  it('R1 P2: My Learning SQL projects only the six owner-history fields', async () => {
    const source = app.get(DataSource);
    const actor = await authenticateLearningActor(app, source);
    const foreign = await authenticateLearningActor(app, source);
    const course = await publishInitialFixture(source, [lesson('Projection control', 0)]);
    const first = await grant(source, captureFor(actor.id, course));
    const second = await grant(source, captureFor(actor.id, course));
    const hidden = await grant(source, captureFor(foreign.id, course));
    const timestamp = '2026-12-12T00:04:00.000Z';
    await source.query(
      `UPDATE ${databaseSchema(source)}.learning_enrollments
          SET updated_at = $2 WHERE enrollment_id = ANY($1::uuid[])`,
      [[first, second, hidden], timestamp],
    );

    const selects: HistorySql[] = [];
    const original = source.createQueryRunner.bind(source);
    const trace = jest.spyOn(source, 'createQueryRunner').mockImplementation((mode) => {
      const runner = original(mode);
      beforeRunnerQuery(runner, (sql, params) => {
        if (/^select\b[\s\S]*\bfrom\s+[a-z0-9_.]*learning_enrollments\b/u.test(sql)) {
          selects.push({ sql, params });
        }
      });
      return runner;
    });
    try {
      const response = await withIdentity(
        request(app.getHttpServer()).get('/api/v1/learning?limit=2'),
        actor,
      ).expect(200);
      expect(response.body).toEqual({
        data: [first, second]
          .sort()
          .reverse()
          .map((target) => ({
            enrollmentTarget: target,
            courseId: course.id,
            acquiredCourseRevisionId: course.revisionId,
            authorizedContentRevisionId: course.revisionId,
            accessState: 'AVAILABLE',
            restrictionNotice: null,
            updatedAt: timestamp,
          })),
        meta: { currentPage: 1, itemsPerPage: 2, totalItems: 2, totalPages: 1 },
        links: expect.objectContaining({ current: expect.stringContaining('/api/v1/learning') }),
      });
      expect(selects.some(({ sql }) => /^select\s+count\s*\(/u.test(sql))).toBe(true);
      expect(selects.some(({ sql }) => /\bfor update\b/u.test(sql))).toBe(true);
      const lists = selects.filter(
        ({ sql }) =>
          /\border by\b/u.test(sql) &&
          !/\bfor update\b/u.test(sql) &&
          !/^select\s+count\s*\(/u.test(sql),
      );
      expect(lists).toHaveLength(1);
      const list = lists[0];
      if (list === undefined) throw new Error('Did not reach the owned SQL page selection.');
      const ownerParam = /\bwhere\b[\s\S]*?\blearner_id\s*=\s*\$(\d+)/u.exec(list.sql)?.[1];
      expect(ownerParam).toBeDefined();
      expect(list.params[Number(ownerParam) - 1]).toBe(actor.id);
      const projection = /^select\s+([\s\S]+?)\s+from\b/u.exec(list.sql)?.[1];
      const fields = projection
        ?.split(',')
        .map((part) => /^(?:\w+\.)?(\w+)(?:\s+as\s+(\w+))?$/u.exec(part.trim()));
      const order = /\border by\s+(\w+(?:\.\w+)?)\s+desc,\s*(\w+(?:\.\w+)?)\s+desc\b/u.exec(
        list.sql,
      );
      const orderColumns = order
        ?.slice(1)
        .map(
          (expression) =>
            fields?.find((field) => field?.[2] === expression)?.[1] ?? expression.split('.').at(-1),
        );
      expect(orderColumns).toEqual(['updated_at', 'enrollment_id']);
      const selected = fields?.map((field) => field?.[1]);
      expect(selected?.sort()).toEqual([
        'acquired_course_revision_id',
        'course_id',
        'enrollment_id',
        'learner_id',
        'status',
        'updated_at',
      ]);
    } finally {
      trace.mockRestore();
    }
  });

  it('R1 P3: My Learning Swagger publishes the same safe page maximum as runtime', async () => {
    const actor = await authenticateLearningActor(app, app.get(DataSource));
    const client = request(app.getHttpServer());
    await withIdentity(
      client.get(`/api/v1/learning?page=${Number.MAX_SAFE_INTEGER}`),
      actor,
    ).expect(200);
    const tooLarge = await withIdentity(
      client.get(`/api/v1/learning?page=${Number.MAX_SAFE_INTEGER + 1}`),
      actor,
    ).expect(400);
    expect(tooLarge.body).toMatchObject({ status: 400, code: 'REQUEST_INVALID' });

    const document = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().setTitle('Learning').build(),
    );
    const parameter = document.paths['/api/v1/learning']?.get?.parameters?.find(
      (candidate) => 'name' in candidate && candidate.name === 'page' && candidate.in === 'query',
    );
    expect(parameter).toMatchObject({
      schema: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER, default: 1 },
    });
  });
});

interface HistorySql {
  readonly sql: string;
  readonly params: readonly unknown[];
}

interface PageSqlEvent {
  readonly runner: QueryRunner;
  readonly sql: string;
}

interface LearningListItem {
  readonly enrollmentTarget: string;
}

function observeCatalogListSnapshots(
  ports: CatalogLearningScopedPorts,
  wrapResolver: (resolver: CatalogLearningListSnapshotPort) => CatalogLearningListSnapshotPort,
): CatalogLearningScopedPorts {
  return {
    ...ports,
    listSnapshot: wrapResolver(ports.listSnapshot),
    listSnapshotForPage: (keys) => wrapResolver(ports.listSnapshotForPage(keys)),
  };
}

interface SnapshotObservation {
  readonly acquiredId: string;
  readonly selectedId: string | null;
}

interface ProgressRow {
  readonly learner: string;
  readonly lesson: string;
  readonly completed: Date | null;
}

function lesson(title: string, order: number): FixtureLesson {
  return { id: randomUUID(), title, order };
}

function lessonResponse(member: FixtureLesson): object {
  return {
    stableLessonId: member.id,
    title: member.title,
    position: member.order,
    completedAt: null,
  };
}

async function grant(source: DataSource, input: FixtureCapture): Promise<string> {
  const granted = await source.transaction((manager) =>
    LearningCapturedAcquisitionScopeFactory.withManager({
      manager,
    }).scope.grantCapturedAcquisition.grantCapturedAcquisition(input),
  );
  expect(granted.outcome).toBe('CREATED');
  return granted.enrollmentId;
}

async function readProgress(
  source: DataSource,
  revisionId: string,
): Promise<readonly ProgressRow[]> {
  return source.query(
    `SELECT learner_id AS learner, stable_lesson_id AS lesson, completed_at AS completed
      FROM ${databaseSchema(source)}.learning_lesson_progress WHERE acquired_course_revision_id = $1`,
    [revisionId],
  );
}
