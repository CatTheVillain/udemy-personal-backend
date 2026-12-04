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
  IsolatedPostgresDatabaseOptions,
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

interface CatalogLockActivityRow {
  readonly blocking_pids?: unknown;
  readonly pid?: unknown;
  readonly query?: unknown;
  readonly wait_event_type?: unknown;
}

interface ObservedLockRow {
  readonly blocked_by_locker?: unknown;
}

type Capability = 'content_moderator' | 'instructor';

let activeObserver: DataSource;
let activePlan: IsolatedPostgresPlan;

describe('Catalog initial publication concurrency', () => {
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
    app = await createCatalogApplication();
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

  it('C5 publishes an accepted current initial revision atomically while keeping it ACCEPTED', async () => {
    const moderator = await createModerator(app, observer, plan);
    const draft = await createAcceptedInitial(app, moderator);

    const response = await publish(app, moderator, draft, draft.courseVersion).expect(200);

    expect(response.body.data).toEqual(
      expect.objectContaining({
        courseId: draft.courseId,
        publishedRevisionId: draft.currentInitialCandidateId,
        courseVersion: draft.courseVersion + 1,
        publishedAt: expect.any(String),
      }),
    );
    await expectPublishedState(draft, moderator.userId);
    await expectInitialPublicListing(draft);
  });

  it('C5 rejects a stale expected course version without changing pointer, lifecycle, or history', async () => {
    const moderator = await createModerator(app, observer, plan);
    const draft = await createAcceptedInitial(app, moderator);

    const response = await publish(app, moderator, draft, draft.courseVersion + 1).expect(409);

    expect(response.body.code).toBe('STALE_COURSE_VERSION');
    await expectUnpublishedAcceptedState(draft);
  });

  it('rejects an initial public listing that binds a course to another course history', async () => {
    const moderator = await createModerator(app, observer, plan);
    const target = await createAcceptedInitial(app, moderator);
    const source = await createAcceptedInitial(app, moderator);
    await publish(app, moderator, source, source.courseVersion).expect(200);

    const foreignHistoryId = await readPublicationHistoryId(source);
    await expect(
      observer.query(
        `INSERT INTO "${plan.schemaName}".catalog_course_public_listings (course_id, publication_history_id)
         VALUES ($1, $2)`,
        [target.courseId, foreignHistoryId],
      ),
    ).rejects.toMatchObject({ code: '23503' });

    await expectInitialPublicListing(source);
    await expectNoInitialPublicListing(target.courseId);
  });

  it('rolls back first publication when the initial listing write fails', async () => {
    const moderator = await createModerator(app, observer, plan);
    const draft = await createAcceptedInitial(app, moderator);
    const removeFault = await installInitialPublicListingFailure();

    try {
      const response = await publish(app, moderator, draft, draft.courseVersion);

      expect(response.status).toBe(500);
      await expectUnpublishedAcceptedState(draft);
    } finally {
      await removeFault();
    }
  });

  it('does not backfill an initial public listing for a publication created before the migration', async () => {
    const legacyPlan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(randomBytes(32).toString('hex'), await loopbackPort()),
    );
    const legacyRun = await startIsolatedPostgres(legacyPlan);
    const originalObserver = activeObserver;
    const originalPlan = activePlan;
    let legacyApplication: INestApplication | undefined;
    let legacyObserver: DataSource | undefined;
    let verification: DataSource | undefined;

    try {
      await legacyRun.migrate({ createDataSource: createPreInitialListingDataSource });
      applyEnvironment(legacyPlan);
      legacyObserver = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(legacyPlan));
      await legacyObserver.initialize();
      activeObserver = legacyObserver;
      activePlan = legacyPlan;
      legacyApplication = await createCatalogApplication();
      const moderator = await createModerator(legacyApplication, legacyObserver, legacyPlan);
      const draft = await createAcceptedInitial(legacyApplication, moderator);
      await persistPreInitialListingPublication(legacyObserver, draft, moderator.userId);
      await legacyApplication.close();
      legacyApplication = undefined;
      await legacyObserver.destroy();
      legacyObserver = undefined;

      await legacyRun.migrate({ createDataSource: createIdentityDataSource });
      verification = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(legacyPlan));
      await verification.initialize();
      const history = await verification.query(
        `SELECT published_revision_id, published_by_id, course_version
         FROM "${legacyPlan.schemaName}".catalog_course_publication_history WHERE course_id = $1`,
        [draft.courseId],
      );
      expect(history).toEqual([
        {
          published_revision_id: draft.currentInitialCandidateId,
          published_by_id: moderator.userId,
          course_version: draft.courseVersion + 1,
        },
      ]);
      const listings = await verification.query(
        `SELECT COUNT(*)::integer AS count
         FROM "${legacyPlan.schemaName}".catalog_course_public_listings WHERE course_id = $1`,
        [draft.courseId],
      );
      expect(listings).toEqual([{ count: 0 }]);
    } finally {
      activeObserver = originalObserver;
      activePlan = originalPlan;
      applyEnvironment(originalPlan);
      const results = await Promise.allSettled([
        legacyApplication?.close() ?? Promise.resolve(),
        legacyObserver?.isInitialized ? legacyObserver.destroy() : Promise.resolve(),
        verification?.isInitialized ? verification.destroy() : Promise.resolve(),
        legacyRun.cleanup(),
      ]);
      const failed = results.find((result) => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    }
  });

  it('C5 serializes two publication contenders behind an observed PostgreSQL Course lock', async () => {
    const firstModerator = await createModerator(app, observer, plan);
    const secondModerator = await createModerator(app, observer, plan);
    expect(firstModerator.userId).not.toBe(secondModerator.userId);
    const draft = await createAcceptedInitial(app, firstModerator);
    const secondApplication = await createCatalogApplication();
    const locker = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await locker.initialize();
    const runner = locker.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    const lockerBackendPid = await databaseBackendPid(runner);
    let transactionClosed = false;
    let first: Promise<Response> | undefined;
    let second: Promise<Response> | undefined;

    try {
      await runner.query(
        `SELECT id FROM "${plan.schemaName}".catalog_courses WHERE id = $1 FOR UPDATE`,
        [draft.courseId],
      );
      first = dispatchPublish(app, firstModerator, draft, draft.courseVersion);
      await waitForObservedCourseLockWaiters(observer, lockerBackendPid, 1);
      second = dispatchPublish(secondApplication, secondModerator, draft, draft.courseVersion);
      await waitForObservedCourseLockWaiters(observer, lockerBackendPid, 2);
      await runner.commitTransaction();
      transactionClosed = true;

      const responses = await Promise.all([first, second]);
      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      expect(responses.find((response) => response.status === 409)?.body.code).toBe(
        'REVISION_NOT_CURRENT_ACCEPTED',
      );
      const winningModerator = responses[0]?.status === 200 ? firstModerator : secondModerator;
      await expectPublishedState(draft, winningModerator.userId);
      await expectInitialPublicListing(draft);
    } finally {
      if (!transactionClosed) await runner.rollbackTransaction();
      await runner.release();
      await locker.destroy();
      await Promise.allSettled([first, second].filter(isResponsePromise));
      await secondApplication.close();
    }
  });

  it('C4 serializes two review contenders behind an observed PostgreSQL Course lock', async () => {
    const owner = await createInstructor(app, observer, plan);
    const firstModerator = await createModerator(app, observer, plan);
    const secondModerator = await createModerator(app, observer, plan);
    expect(firstModerator.userId).not.toBe(secondModerator.userId);
    const draft = await createInitialCourse(app, owner);
    await submit(app, owner, draft).expect(200);
    const secondApplication = await createCatalogApplication();
    const locker = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await locker.initialize();
    const runner = locker.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    const lockerBackendPid = await databaseBackendPid(runner);
    let transactionClosed = false;
    let first: Promise<Response> | undefined;
    let second: Promise<Response> | undefined;

    try {
      await runner.query(
        `SELECT id FROM "${plan.schemaName}".catalog_courses WHERE id = $1 FOR UPDATE`,
        [draft.courseId],
      );
      first = dispatchReview(app, firstModerator, draft, { decision: 'ACCEPT' });
      await waitForObservedCourseLockWaiters(observer, lockerBackendPid, 1);
      second = dispatchReview(secondApplication, secondModerator, draft, { decision: 'ACCEPT' });
      await waitForObservedCourseLockWaiters(observer, lockerBackendPid, 2);
      await runner.commitTransaction();
      transactionClosed = true;

      const responses = await Promise.all([first, second]);
      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      const winningModerator = responses[0]?.status === 200 ? firstModerator : secondModerator;
      await expectReviewedRevision(draft.currentInitialCandidateId, winningModerator.userId);
      await expectUnpublishedAcceptedState(draft);
    } finally {
      if (!transactionClosed) await runner.rollbackTransaction();
      await runner.release();
      await locker.destroy();
      await Promise.allSettled([first, second].filter(isResponsePromise));
      await secondApplication.close();
    }
  });

  it('C5 denies publication after content_moderator revocation behind an observed real lock wait', async () => {
    const moderator = await createModerator(app, observer, plan);
    const draft = await createAcceptedInitial(app, moderator);
    const locker = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await locker.initialize();
    const runner = locker.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    const lockerBackendPid = await databaseBackendPid(runner);
    let transactionClosed = false;
    let published: Promise<Response> | undefined;

    try {
      await lockCapability(runner, moderator.userId, 'content_moderator');
      published = dispatchPublish(app, moderator, draft, draft.courseVersion);
      await waitForObservedCatalogLocks(observer, lockerBackendPid, 1);
      await revokeCapability(runner, moderator.userId, 'content_moderator');
      await runner.commitTransaction();
      transactionClosed = true;

      expect((await published).status).toBe(403);
      await expectUnpublishedAcceptedState(draft);
    } finally {
      if (!transactionClosed) await runner.rollbackTransaction();
      await runner.release();
      await locker.destroy();
      await Promise.allSettled([published].filter(isResponsePromise));
    }
  });
});

async function createCatalogApplication(): Promise<INestApplication> {
  const application = await NestFactory.create(AppModule, { abortOnError: false, logger: false });
  configureApplication(application);
  await application.init();
  return application;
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
  const rows = await source.query(
    `SELECT id FROM "${currentPlan.schemaName}".identity_users WHERE normalized_email = $1`,
    [email],
  );
  const userId = rows[0]?.id;
  if (typeof userId !== 'string') throw new Error('Expected registered catalog user.');
  return { cookie, csrfToken: await activeCsrf(application, cookie), userId };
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
      title: 'Publication draft',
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

async function createAcceptedInitial(
  application: INestApplication,
  moderator: AuthenticatedActor,
): Promise<InitialCourseResponse> {
  const instructor = await createInstructor(application, activeObserver, activePlan);
  const draft = await createInitialCourse(application, instructor);
  await submit(application, instructor, draft).expect(200);
  await review(application, moderator, draft, { decision: 'ACCEPT' }).expect(200);
  return draft;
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

function publish(
  application: INestApplication,
  moderator: AuthenticatedActor,
  draft: InitialCourseResponse,
  expectedCourseVersion: number,
): Test {
  return request(application.getHttpServer())
    .post(
      `/api/v1/moderation/courses/${draft.courseId}/revisions/${draft.currentInitialCandidateId}/publish`,
    )
    .set('Origin', ORIGIN)
    .set('Cookie', moderator.cookie)
    .set('X-CSRF-Token', moderator.csrfToken)
    .send({ expectedCourseVersion });
}

async function dispatchPublish(
  application: INestApplication,
  moderator: AuthenticatedActor,
  draft: InitialCourseResponse,
  expectedCourseVersion: number,
): Promise<Response> {
  return publish(application, moderator, draft, expectedCourseVersion);
}

async function dispatchReview(
  application: INestApplication,
  moderator: AuthenticatedActor,
  draft: InitialCourseResponse,
  input: object,
): Promise<Response> {
  return review(application, moderator, draft, input);
}

async function expectPublishedState(
  draft: InitialCourseResponse,
  moderatorId: string,
): Promise<void> {
  const course = await activeObserver.query(
    `SELECT current_initial_candidate_id, current_published_revision_id, course_version
     FROM "${activePlan.schemaName}".catalog_courses WHERE id = $1`,
    [draft.courseId],
  );
  expect(course).toEqual([
    {
      current_initial_candidate_id: null,
      current_published_revision_id: draft.currentInitialCandidateId,
      course_version: draft.courseVersion + 1,
    },
  ]);
  await expectRevisionLifecycle(draft.currentInitialCandidateId, 'ACCEPTED');
  const history = await activeObserver.query(
    `SELECT course_id, published_revision_id, previous_published_revision_id, published_by_id, course_version
     FROM "${activePlan.schemaName}".catalog_course_publication_history WHERE course_id = $1`,
    [draft.courseId],
  );
  expect(history).toEqual([
    {
      course_id: draft.courseId,
      published_revision_id: draft.currentInitialCandidateId,
      previous_published_revision_id: null,
      published_by_id: moderatorId,
      course_version: draft.courseVersion + 1,
    },
  ]);
}

async function expectUnpublishedAcceptedState(draft: InitialCourseResponse): Promise<void> {
  const course = await activeObserver.query(
    `SELECT current_initial_candidate_id, current_published_revision_id, course_version
     FROM "${activePlan.schemaName}".catalog_courses WHERE id = $1`,
    [draft.courseId],
  );
  expect(course).toEqual([
    {
      current_initial_candidate_id: draft.currentInitialCandidateId,
      current_published_revision_id: null,
      course_version: draft.courseVersion,
    },
  ]);
  await expectRevisionLifecycle(draft.currentInitialCandidateId, 'ACCEPTED');
  const history = await activeObserver.query(
    `SELECT COUNT(*)::integer AS count FROM "${activePlan.schemaName}".catalog_course_publication_history WHERE course_id = $1`,
    [draft.courseId],
  );
  expect(history).toEqual([{ count: 0 }]);
  await expectNoInitialPublicListing(draft.courseId);
}

async function expectInitialPublicListing(draft: InitialCourseResponse): Promise<void> {
  const historyId = await readPublicationHistoryId(draft);
  const listings = await activeObserver.query(
    `SELECT course_id, publication_history_id
     FROM "${activePlan.schemaName}".catalog_course_public_listings WHERE course_id = $1`,
    [draft.courseId],
  );
  expect(listings).toEqual([{ course_id: draft.courseId, publication_history_id: historyId }]);
}

async function expectNoInitialPublicListing(courseId: string): Promise<void> {
  const listings = await activeObserver.query(
    `SELECT COUNT(*)::integer AS count
     FROM "${activePlan.schemaName}".catalog_course_public_listings WHERE course_id = $1`,
    [courseId],
  );
  expect(listings).toEqual([{ count: 0 }]);
}

async function readPublicationHistoryId(draft: InitialCourseResponse): Promise<string> {
  const history = await activeObserver.query(
    `SELECT id FROM "${activePlan.schemaName}".catalog_course_publication_history WHERE course_id = $1`,
    [draft.courseId],
  );
  if (history.length !== 1)
    throw new Error('Expected exactly one initial publication history row.');
  const historyId = history[0]?.id;
  if (typeof historyId !== 'string')
    throw new Error('Expected initial publication history identifier.');
  return historyId;
}

async function installInitialPublicListingFailure(): Promise<() => Promise<void>> {
  const functionName = 'catalog_test_reject_initial_public_listing';
  const triggerName = 'trg_catalog_test_reject_initial_public_listing';
  await activeObserver.query(
    `CREATE FUNCTION "${activePlan.schemaName}".${functionName}()
     RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       RAISE EXCEPTION 'controlled initial public listing failure' USING ERRCODE = 'P0001';
     END $$`,
  );
  await activeObserver.query(
    `CREATE TRIGGER ${triggerName}
     BEFORE INSERT ON "${activePlan.schemaName}".catalog_course_public_listings
     FOR EACH ROW EXECUTE FUNCTION "${activePlan.schemaName}".${functionName}()`,
  );
  return async (): Promise<void> => {
    await activeObserver.query(
      `DROP TRIGGER IF EXISTS ${triggerName} ON "${activePlan.schemaName}".catalog_course_public_listings`,
    );
    await activeObserver.query(
      `DROP FUNCTION IF EXISTS "${activePlan.schemaName}".${functionName}()`,
    );
  };
}

function createPreInitialListingDataSource(options: IsolatedPostgresDatabaseOptions): DataSource {
  const source = createIdentityDataSource(options);
  if (!Array.isArray(source.options.migrations) || source.options.migrations.length === 0) {
    throw new Error('Expected ordered identity migrations.');
  }
  return new DataSource({
    ...source.options,
    migrations: source.options.migrations.slice(0, -1),
  });
}

async function persistPreInitialListingPublication(
  source: DataSource,
  draft: InitialCourseResponse,
  moderatorId: string,
): Promise<void> {
  await source.transaction(async (manager) => {
    await manager.query(
      `UPDATE "${activePlan.schemaName}".catalog_courses
       SET current_published_revision_id = $2, current_initial_candidate_id = NULL,
           course_version = $3 WHERE id = $1`,
      [draft.courseId, draft.currentInitialCandidateId, draft.courseVersion + 1],
    );
    await manager.query(
      `INSERT INTO "${activePlan.schemaName}".catalog_course_publication_history
       (course_id, published_revision_id, previous_published_revision_id, published_by_id, course_version)
       VALUES ($1, $2, NULL, $3, $4)`,
      [draft.courseId, draft.currentInitialCandidateId, moderatorId, draft.courseVersion + 1],
    );
  });
}

async function expectRevisionLifecycle(revisionId: string, lifecycle: string): Promise<void> {
  const rows = await activeObserver.query(
    `SELECT lifecycle FROM "${activePlan.schemaName}".catalog_course_revisions WHERE id = $1`,
    [revisionId],
  );
  expect(rows).toEqual([{ lifecycle }]);
}

async function expectReviewedRevision(revisionId: string, reviewerId: string): Promise<void> {
  const rows = await activeObserver.query(
    `SELECT lifecycle, reviewed_by_id FROM "${activePlan.schemaName}".catalog_course_revisions WHERE id = $1`,
    [revisionId],
  );
  expect(rows).toEqual([{ lifecycle: 'ACCEPTED', reviewed_by_id: reviewerId }]);
}

async function databaseBackendPid(runner: QueryRunner): Promise<number> {
  const rows = await runner.query('SELECT pg_backend_pid() AS pid');
  const pid = rows[0]?.pid;
  if (typeof pid !== 'number') throw new Error('Expected PostgreSQL backend PID.');
  return pid;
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

async function waitForObservedCourseLockWaiters(
  source: DataSource,
  lockerBackendPid: number,
  requiredWaiters: number,
): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const rows: CatalogLockActivityRow[] = await source.query(
      `SELECT pid, query, wait_event_type, pg_blocking_pids(pid) AS blocking_pids
       FROM pg_stat_activity
       WHERE datname = current_database() AND pid <> $1`,
      [lockerBackendPid],
    );
    const courseWaiters = rows.filter(
      (row) =>
        row.wait_event_type === 'Lock' &&
        isCatalogCourseForUpdateQuery(row.query) &&
        readBlockingPids(row.blocking_pids).length > 0,
    );
    if (
      courseWaiters.length >= requiredWaiters &&
      courseWaiters.every((row) => hasBlockingPathToLocker(row, rows, lockerBackendPid))
    ) {
      return;
    }
    await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  throw new Error(`Expected ${requiredWaiters} Course FOR UPDATE waiters chained to the locker.`);
}

function isCatalogCourseForUpdateQuery(query: unknown): boolean {
  if (typeof query !== 'string') return false;
  const normalized = query.replaceAll('"', '').replace(/\s+/g, ' ').toLowerCase();
  return normalized.includes('catalog_courses') && normalized.includes('for update');
}

function readBlockingPids(value: unknown): number[] {
  if (!Array.isArray(value) || !value.every((pid) => typeof pid === 'number')) return [];
  return value;
}

function hasBlockingPathToLocker(
  initialRow: CatalogLockActivityRow,
  rows: readonly CatalogLockActivityRow[],
  lockerBackendPid: number,
): boolean {
  const pending = [...readBlockingPids(initialRow.blocking_pids)];
  const visited = new Set<number>();
  while (pending.length > 0) {
    const pid = pending.pop();
    if (pid === undefined || visited.has(pid)) continue;
    if (pid === lockerBackendPid) return true;
    visited.add(pid);
    const blocker = rows.find((row) => row.pid === pid);
    if (blocker !== undefined) pending.push(...readBlockingPids(blocker.blocking_pids));
  }
  return false;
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
