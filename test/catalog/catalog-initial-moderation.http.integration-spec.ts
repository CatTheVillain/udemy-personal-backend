import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';

import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import request, { Response, Test } from 'supertest';
import { DataSource, QueryRunner } from 'typeorm';

import { AppModule } from '../../src/app.module';
import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import { configureApplication } from '../../src/main';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  IsolatedPostgresPlan,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';

const ORIGIN = 'http://localhost:4200';
const PASSWORD = 'literal valid password';

interface AuthenticatedActor {
  readonly cookie: string;
  readonly csrfToken: string;
  readonly userId: string;
}

interface InitialCourseResponse {
  readonly courseId: string;
  readonly courseVersion: number;
  readonly currentInitialCandidateId: string;
}

type Capability = 'content_moderator' | 'instructor';

interface ObservedLockRow {
  readonly blocked_by_locker?: unknown;
}

let activeObserver: DataSource;
let activePlan: IsolatedPostgresPlan;

describe('Catalog initial moderation HTTP', () => {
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
    activeObserver = observer;
    activePlan = plan;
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

  it('C3 submits the current initial DRAFT for its instructor', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);

    const response = await request(app.getHttpServer())
      .post(`/api/v1/courses/${draft.courseId}/revisions/${draft.currentInitialCandidateId}/submit`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({})
      .expect(200);

    expect(response.body.data).toEqual(
      expect.objectContaining({
        courseId: draft.courseId,
        revisionId: draft.currentInitialCandidateId,
        lifecycle: 'SUBMITTED',
      }),
    );
  });

  it('C3 rejects a non-empty body without advancing the current initial DRAFT', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);

    await request(app.getHttpServer())
      .post(`/api/v1/courses/${draft.courseId}/revisions/${draft.currentInitialCandidateId}/submit`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({ lifecycle: 'ACCEPTED' })
      .expect(400);

    await expectRevisionLifecycle(draft.currentInitialCandidateId, 'DRAFT');
  });

  it('documents C3 empty-body, C4 review, and C5 expected-version request schemas', async () => {
    const document = await request(app.getHttpServer()).get('/api/v1/docs-json').expect(200);
    const paths = readRecord(document.body, 'paths');
    const submit = readRecord(paths, '/api/v1/courses/{courseId}/revisions/{revisionId}/submit');
    const review = readRecord(
      paths,
      '/api/v1/moderation/courses/{courseId}/revisions/{revisionId}/review',
    );
    const publish = readRecord(
      paths,
      '/api/v1/moderation/courses/{courseId}/revisions/{revisionId}/publish',
    );

    expect(readRequestSchema(readRecord(submit, 'post'))).toEqual({
      type: 'object',
      additionalProperties: false,
      maxProperties: 0,
    });
    const reviewSchema = readRequestSchema(readRecord(review, 'post'));
    expect(resolveRequestSchema(document.body, reviewSchema)).toMatchObject({
      type: 'object',
      required: ['decision'],
      additionalProperties: false,
      properties: {
        decision: { type: 'string', enum: ['ACCEPT', 'RETURN'] },
        resolvedClassification: { type: 'string', nullable: true, maxLength: 64 },
        reason: { type: 'string', nullable: true, maxLength: 5000 },
      },
    });
    const publishSchema = readRequestSchema(readRecord(publish, 'post'));
    expect(resolveRequestSchema(document.body, publishSchema)).toEqual({
      type: 'object',
      required: ['expectedCourseVersion'],
      additionalProperties: false,
      properties: {
        expectedCourseVersion: { type: 'integer', minimum: 0, maximum: 2147483647 },
      },
    });

    const reviewResponseSchema = resolveRequestSchema(
      document.body,
      readResponseSchema(readRecord(review, 'post'), '200'),
    );
    const lifecycleSchema = resolveRequestSchema(
      document.body,
      readRecord(readRecord(reviewResponseSchema, 'properties'), 'data'),
    );
    const lifecycleProperties = readRecord(lifecycleSchema, 'properties');
    expect(lifecycleProperties.submittedAt).toEqual({
      type: 'string',
      format: 'date-time',
      nullable: true,
    });
    expect(lifecycleProperties.reviewedAt).toEqual({
      type: 'string',
      format: 'date-time',
      nullable: true,
    });
  });

  it('C4 lets a distinct content_moderator accept a submitted revision and defaults classification', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);
    await submit(app, instructor, draft).expect(200);

    const response = await review(app, moderator, draft, { decision: 'ACCEPT' }).expect(200);

    expect(response.body.data).toEqual(
      expect.objectContaining({
        courseId: draft.courseId,
        revisionId: draft.currentInitialCandidateId,
        lifecycle: 'ACCEPTED',
      }),
    );
    const revisions = await observer.query(
      `SELECT lifecycle, reviewed_by_id, resolved_classification, reviewed_course_version,
              reviewed_source_revision_id, review_reason
       FROM "${plan.schemaName}".catalog_course_revisions WHERE id = $1`,
      [draft.currentInitialCandidateId],
    );
    expect(revisions).toEqual([
      expect.objectContaining({
        lifecycle: 'ACCEPTED',
        reviewed_by_id: moderator.userId,
        resolved_classification: 'SUBSTANTIAL',
        reviewed_course_version: draft.courseVersion,
        reviewed_source_revision_id: null,
        review_reason: null,
      }),
    ]);
    await expectPublicationUntouched(draft);
  });

  it('C4 allows a moderator to return but never accepts self-review', async () => {
    const selfReviewer = await createModerator(app, observer, plan);
    const independentModerator = await createModerator(app, observer, plan);
    const draft = await createOwnedSubmittedCandidate(observer, plan, selfReviewer.userId);

    await review(app, selfReviewer, draft, { decision: 'ACCEPT' }).expect(403);
    await expectRevisionLifecycle(draft.currentInitialCandidateId, 'SUBMITTED');
    await review(app, independentModerator, draft, {
      decision: 'RETURN',
      reason: 'Please clarify the lesson sequence.',
      resolvedClassification: 'MINOR',
    }).expect(200);
    const revisions = await observer.query(
      `SELECT lifecycle, reviewed_by_id, resolved_classification, review_reason
       FROM "${plan.schemaName}".catalog_course_revisions WHERE id = $1`,
      [draft.currentInitialCandidateId],
    );
    expect(revisions).toEqual([
      expect.objectContaining({
        lifecycle: 'RETURNED',
        reviewed_by_id: independentModerator.userId,
        resolved_classification: null,
        review_reason: 'Please clarify the lesson sequence.',
      }),
    ]);
    await expectPublicationUntouched(draft);
  });

  it('C4 rejects structurally invalid review classification without changing a submitted revision', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);
    await submit(app, instructor, draft).expect(200);

    await review(app, moderator, draft, {
      decision: 'ACCEPT',
      resolvedClassification: ['MINOR'],
    }).expect(400);
    await expectRevisionLifecycle(draft.currentInitialCandidateId, 'SUBMITTED');
    await expectPublicationUntouched(draft);
  });

  it('C4 turns a malformed decision into validation_error before any domain transition', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);

    const response = await review(app, moderator, draft, { decision: 7 }).expect(400);

    expect(response.body.code).toBe('validation_error');
    await expectRevisionLifecycle(draft.currentInitialCandidateId, 'DRAFT');
    await expectPublicationUntouched(draft);
  });

  it('C4 denies a submitted revision to an actor without content_moderator and leaves it unchanged', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const nonModerator = await createAuthenticatedUser(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);
    await submit(app, instructor, draft).expect(200);

    await review(app, nonModerator, draft, { decision: 'ACCEPT' }).expect(403);
    await expectRevisionLifecycle(draft.currentInitialCandidateId, 'SUBMITTED');
    await expectPublicationUntouched(draft);
  });

  it('C3 submit wins over C2 replacement when both wait on the same observed Course lock', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);
    const secondApplication = await createCatalogApplication();
    const locker = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await locker.initialize();
    const runner = locker.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    const lockerBackendPid = await databaseBackendPid(runner);
    let transactionClosed = false;
    let submitResponse: Promise<Response> | undefined;
    let replaceResponse: Promise<Response> | undefined;

    try {
      await lockCourse(runner, draft.courseId);
      submitResponse = dispatchSubmit(app, instructor, draft);
      await waitForObservedCatalogLocks(observer, lockerBackendPid, 1);
      replaceResponse = dispatchReplacement(secondApplication, instructor, draft);
      await waitForObservedCatalogLocks(observer, lockerBackendPid, 2);
      await runner.commitTransaction();
      transactionClosed = true;

      const [submitted, replaced] = await Promise.all([submitResponse, replaceResponse]);
      expect(submitted.status).toBe(200);
      expect(replaced.status).toBe(409);
      await expectRevisionLifecycle(draft.currentInitialCandidateId, 'SUBMITTED');
      await expectPublicationUntouched(draft);
    } finally {
      if (!transactionClosed) await runner.rollbackTransaction();
      await runner.release();
      await locker.destroy();
      await Promise.allSettled([submitResponse, replaceResponse].filter(isResponsePromise));
      await secondApplication.close();
    }
  });

  it('C2 replacement wins over C3 submit when both wait on the same observed Course lock', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);
    const secondApplication = await createCatalogApplication();
    const locker = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await locker.initialize();
    const runner = locker.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    const lockerBackendPid = await databaseBackendPid(runner);
    let transactionClosed = false;
    let replaceResponse: Promise<Response> | undefined;
    let submitResponse: Promise<Response> | undefined;

    try {
      await lockCourse(runner, draft.courseId);
      replaceResponse = dispatchReplacement(app, instructor, draft);
      await waitForObservedCatalogLocks(observer, lockerBackendPid, 1);
      submitResponse = dispatchSubmit(secondApplication, instructor, draft);
      await waitForObservedCatalogLocks(observer, lockerBackendPid, 2);
      await runner.commitTransaction();
      transactionClosed = true;

      const [replaced, submitted] = await Promise.all([replaceResponse, submitResponse]);
      expect(replaced.status).toBe(201);
      expect(submitted.status).toBe(409);
      await expectRevisionLifecycle(draft.currentInitialCandidateId, 'SUPERSEDED');
    } finally {
      if (!transactionClosed) await runner.rollbackTransaction();
      await runner.release();
      await locker.destroy();
      await Promise.allSettled([replaceResponse, submitResponse].filter(isResponsePromise));
      await secondApplication.close();
    }
  });

  it('C3 denies a command after its instructor capability is revoked behind an observed real lock wait', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);
    const locker = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await locker.initialize();
    const runner = locker.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    const lockerBackendPid = await databaseBackendPid(runner);
    let transactionClosed = false;
    let submitted: Promise<Response> | undefined;

    try {
      await lockCapability(runner, instructor.userId, 'instructor');
      submitted = dispatchSubmit(app, instructor, draft);
      await waitForObservedCatalogLocks(observer, lockerBackendPid, 1);
      await revokeCapability(runner, instructor.userId, 'instructor');
      await runner.commitTransaction();
      transactionClosed = true;

      expect((await submitted).status).toBe(403);
      await expectRevisionLifecycle(draft.currentInitialCandidateId, 'DRAFT');
      await expectPublicationUntouched(draft);
    } finally {
      if (!transactionClosed) await runner.rollbackTransaction();
      await runner.release();
      await locker.destroy();
      await Promise.allSettled([submitted].filter(isResponsePromise));
    }
  });

  it('C4 denies review after content_moderator revocation behind an observed real lock wait', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);
    await submit(app, instructor, draft).expect(200);
    const locker = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await locker.initialize();
    const runner = locker.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    const lockerBackendPid = await databaseBackendPid(runner);
    let transactionClosed = false;
    let reviewed: Promise<Response> | undefined;

    try {
      await lockCapability(runner, moderator.userId, 'content_moderator');
      reviewed = dispatchReview(app, moderator, draft, { decision: 'ACCEPT' });
      await waitForObservedCatalogLocks(observer, lockerBackendPid, 1);
      await revokeCapability(runner, moderator.userId, 'content_moderator');
      await runner.commitTransaction();
      transactionClosed = true;

      if (reviewed === undefined) throw new Error('Expected dispatched review.');
      expect((await reviewed).status).toBe(403);
      await expectRevisionLifecycle(draft.currentInitialCandidateId, 'SUBMITTED');
      await expectPublicationUntouched(draft);
    } finally {
      if (!transactionClosed) await runner.rollbackTransaction();
      await runner.release();
      await locker.destroy();
      await Promise.allSettled([reviewed].filter(isResponsePromise));
    }
  });
});

async function createInstructor(
  application: INestApplication,
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
): Promise<AuthenticatedActor> {
  const actor = await createAuthenticatedUser(application, source, currentPlan);
  await grantCapability(source, currentPlan, actor.userId, 'instructor');
  return { ...actor, csrfToken: await activeCsrf(application, actor.cookie) };
}

async function createOwnedSubmittedCandidate(
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
  ownerId: string,
): Promise<InitialCourseResponse> {
  const courseRows = await source.query(
    `INSERT INTO "${currentPlan.schemaName}".catalog_courses (owner_id)
     VALUES ($1) RETURNING id, course_version`,
    [ownerId],
  );
  const courseId = courseRows[0]?.id;
  const courseVersion = courseRows[0]?.course_version;
  if (typeof courseId !== 'string' || typeof courseVersion !== 'number') {
    throw new Error('Expected owned course fixture.');
  }
  const revisionRows = await source.query(
    `INSERT INTO "${currentPlan.schemaName}".catalog_course_revisions
     (course_id, revision_number, initial_generation, kind, lifecycle, title, price_amount, price_currency,
      submitted_by_id, submitted_at)
     VALUES ($1, 1, 1, 'INITIAL', 'SUBMITTED', 'Self-review candidate', 0, 'USD', $2, NOW())
     RETURNING id`,
    [courseId, ownerId],
  );
  const revisionId = revisionRows[0]?.id;
  if (typeof revisionId !== 'string') throw new Error('Expected owned submitted revision fixture.');
  await source.query(
    `UPDATE "${currentPlan.schemaName}".catalog_courses SET current_initial_candidate_id = $1 WHERE id = $2`,
    [revisionId, courseId],
  );
  return { courseId, courseVersion, currentInitialCandidateId: revisionId };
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

async function createCatalogApplication(): Promise<INestApplication> {
  const application = await NestFactory.create(AppModule, { abortOnError: false, logger: false });
  configureApplication(application);
  await application.init();
  return application;
}

async function grantCapability(
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
  userId: string,
  capability: Capability,
): Promise<void> {
  await source.query(
    `INSERT INTO "${currentPlan.schemaName}".identity_access_capabilities (user_id, capability, active)
     VALUES ($1, $2, true)`,
    [userId, capability],
  );
}

async function createAuthenticatedUser(
  application: INestApplication,
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
): Promise<AuthenticatedActor> {
  const email = `catalog-${randomBytes(8).toString('hex')}@example.test`;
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
  const row = await source.query(
    `SELECT id FROM "${currentPlan.schemaName}".identity_users WHERE normalized_email = $1`,
    [email],
  );
  const userId = row[0]?.id;
  if (typeof userId !== 'string') throw new Error('Expected registered instructor user.');
  return { cookie, csrfToken: await activeCsrf(application, cookie), userId };
}

async function createInitialCourse(
  application: INestApplication,
  instructor: AuthenticatedActor,
): Promise<InitialCourseResponse> {
  const response = await request(application.getHttpServer())
    .post('/api/v1/courses')
    .set('Origin', ORIGIN)
    .set('Cookie', instructor.cookie)
    .set('X-CSRF-Token', instructor.csrfToken)
    .send({
      title: 'Moderation draft',
      description: null,
      price: { amount: 0, currency: 'USD' },
      lessons: [{ title: 'First lesson', order: 0, contentProvenanceId: null }],
    })
    .expect(201);
  const data = response.body?.data;
  if (
    typeof data?.courseId !== 'string' ||
    typeof data?.courseVersion !== 'number' ||
    typeof data?.currentInitialCandidateId !== 'string'
  ) {
    throw new Error('Expected initial Catalog response identifiers.');
  }
  return data;
}

function submit(
  application: INestApplication,
  instructor: AuthenticatedActor,
  draft: InitialCourseResponse,
): Test {
  return request(application.getHttpServer())
    .post(`/api/v1/courses/${draft.courseId}/revisions/${draft.currentInitialCandidateId}/submit`)
    .set('Origin', ORIGIN)
    .set('Cookie', instructor.cookie)
    .set('X-CSRF-Token', instructor.csrfToken)
    .send({});
}

function review(
  application: INestApplication,
  moderator: AuthenticatedActor,
  draft: InitialCourseResponse,
  input: object,
): Test {
  return request(application.getHttpServer())
    .post(
      `/api/v1/moderation/courses/${draft.courseId}/revisions/${draft.currentInitialCandidateId}/review`,
    )
    .set('Origin', ORIGIN)
    .set('Cookie', moderator.cookie)
    .set('X-CSRF-Token', moderator.csrfToken)
    .send(input);
}

async function dispatchSubmit(
  application: INestApplication,
  instructor: AuthenticatedActor,
  draft: InitialCourseResponse,
): Promise<Response> {
  return submit(application, instructor, draft);
}

async function dispatchReplacement(
  application: INestApplication,
  instructor: AuthenticatedActor,
  draft: InitialCourseResponse,
): Promise<Response> {
  return request(application.getHttpServer())
    .post(
      `/api/v1/courses/${draft.courseId}/initial-candidates/${draft.currentInitialCandidateId}/replace`,
    )
    .set('Origin', ORIGIN)
    .set('Cookie', instructor.cookie)
    .set('X-CSRF-Token', instructor.csrfToken)
    .send({
      title: 'Contended replacement',
      description: null,
      price: { amount: 0, currency: 'USD' },
      lessons: [{ title: 'First lesson', order: 0, contentProvenanceId: null }],
    });
}

async function dispatchReview(
  application: INestApplication,
  moderator: AuthenticatedActor,
  draft: InitialCourseResponse,
  input: object,
): Promise<Response> {
  return review(application, moderator, draft, input);
}

async function expectRevisionLifecycle(revisionId: string, lifecycle: string): Promise<void> {
  const rows = await activeObserver.query(
    `SELECT lifecycle FROM "${activePlan.schemaName}".catalog_course_revisions WHERE id = $1`,
    [revisionId],
  );
  expect(rows).toEqual([{ lifecycle }]);
}

async function expectPublicationUntouched(draft: InitialCourseResponse): Promise<void> {
  const courses = await activeObserver.query(
    `SELECT current_initial_candidate_id, current_published_revision_id, course_version
     FROM "${activePlan.schemaName}".catalog_courses WHERE id = $1`,
    [draft.courseId],
  );
  expect(courses).toEqual([
    {
      current_initial_candidate_id: draft.currentInitialCandidateId,
      current_published_revision_id: null,
      course_version: draft.courseVersion,
    },
  ]);
}

async function lockCourse(runner: QueryRunner, courseId: string): Promise<void> {
  await runner.query(
    `SELECT id FROM "${activePlan.schemaName}".catalog_courses WHERE id = $1 FOR UPDATE`,
    [courseId],
  );
}

async function lockCapability(
  runner: QueryRunner,
  userId: string,
  capability: Capability,
): Promise<void> {
  await runner.query(
    `SELECT id FROM "${activePlan.schemaName}".identity_users WHERE id = $1 FOR UPDATE`,
    [userId],
  );
  await runner.query(
    `SELECT user_id FROM "${activePlan.schemaName}".identity_access_capabilities
     WHERE user_id = $1 AND capability = $2 FOR UPDATE`,
    [userId, capability],
  );
}

async function revokeCapability(
  runner: QueryRunner,
  userId: string,
  capability: Capability,
): Promise<void> {
  await runner.query(
    `UPDATE "${activePlan.schemaName}".identity_access_capabilities SET active = false
     WHERE user_id = $1 AND capability = $2`,
    [userId, capability],
  );
}

async function databaseBackendPid(runner: QueryRunner): Promise<number> {
  const rows = await runner.query('SELECT pg_backend_pid() AS pid');
  const pid = rows[0]?.pid;
  if (typeof pid !== 'number') throw new Error('Expected PostgreSQL backend PID.');
  return pid;
}

async function waitForObservedCatalogLocks(
  source: DataSource,
  lockerBackendPid: number,
  requiredWaiters: number,
): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const rows = await source.query(
      `SELECT pid, EXISTS (
         SELECT 1 FROM unnest(pg_blocking_pids(pid)) AS blocking_pid WHERE blocking_pid = $1
       ) AS blocked_by_locker
       FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> $1`,
      [lockerBackendPid],
    );
    if (
      rows.length >= requiredWaiters &&
      rows.some((row: ObservedLockRow) => row.blocked_by_locker === true)
    ) {
      return;
    }
    await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  throw new Error(`Expected ${requiredWaiters} observed PostgreSQL lock waiters.`);
}

function isResponsePromise(value: Promise<Response> | undefined): value is Promise<Response> {
  return value !== undefined;
}

async function bootstrap(
  application: INestApplication,
): Promise<{ cookie: string; csrfToken: string }> {
  const response = await request(application.getHttpServer()).get('/api/v1/auth/csrf').expect(200);
  return { cookie: readCookie(response), csrfToken: readCsrf(response) };
}

async function activeCsrf(application: INestApplication, cookie: string): Promise<string> {
  const response = await request(application.getHttpServer())
    .get('/api/v1/auth/csrf')
    .set('Cookie', cookie)
    .expect(200);
  return readCsrf(response);
}

function readCookie(response: Response): string {
  const first = response.headers['set-cookie']?.[0];
  if (typeof first !== 'string') throw new Error('Expected session cookie.');
  return first.split(';')[0] ?? '';
}

function readCsrf(response: Response): string {
  const csrfToken = response.body?.data?.csrfToken;
  if (typeof csrfToken !== 'string') throw new Error('Expected CSRF token.');
  return csrfToken;
}

function readRecord(value: unknown, key: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Expected object at ${key}.`);
  }
  const result = (value as Record<string, unknown>)[key];
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    throw new Error(`Expected object value for ${key}.`);
  }
  return result as Record<string, unknown>;
}

function readRequestSchema(operation: Record<string, unknown>): Record<string, unknown> {
  const requestBody = readRecord(operation, 'requestBody');
  const content = readRecord(requestBody, 'content');
  return readRecord(readRecord(content, 'application/json'), 'schema');
}

function readResponseSchema(
  operation: Record<string, unknown>,
  status: string,
): Record<string, unknown> {
  const responses = readRecord(operation, 'responses');
  const response = readRecord(responses, status);
  const content = readRecord(response, 'content');
  return readRecord(readRecord(content, 'application/json'), 'schema');
}

function resolveRequestSchema(
  document: unknown,
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const ref = schema.$ref;
  if (ref === undefined) return schema;
  if (typeof ref !== 'string' || !ref.startsWith('#/components/schemas/')) {
    throw new Error('Expected an OpenAPI component schema reference.');
  }
  const schemaName = ref.slice('#/components/schemas/'.length);
  return readRecord(readRecord(readRecord(document, 'components'), 'schemas'), schemaName);
}

function applyEnvironment(currentPlan: IsolatedPostgresPlan): void {
  process.env.NODE_ENV = 'test';
  process.env.CORS_ALLOWED_ORIGINS = ORIGIN;
  process.env.IDENTITY_THROTTLE_HMAC_SECRET = randomBytes(32).toString('base64url');
  process.env.DATABASE_HOST = currentPlan.environment.IDENTITY_TEST_POSTGRES_HOST;
  process.env.DATABASE_PORT = currentPlan.environment.IDENTITY_TEST_POSTGRES_PORT;
  process.env.DATABASE_USERNAME = currentPlan.environment.IDENTITY_TEST_DATABASE_USER;
  process.env.DATABASE_PASSWORD = currentPlan.environment.IDENTITY_TEST_DATABASE_PASSWORD;
  process.env.DATABASE_NAME = currentPlan.databaseName;
  process.env.DATABASE_SCHEMA = currentPlan.schemaName;
}

function loopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close(() => rejectPort(new Error('Expected loopback address.')));
        return;
      }
      server.close((error) =>
        error === undefined ? resolvePort(address.port) : rejectPort(error),
      );
    });
  });
}
