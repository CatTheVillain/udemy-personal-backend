import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';

import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import request, { Response } from 'supertest';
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
let activeObserver: DataSource;
let activePlan: IsolatedPostgresPlan;

interface Actor {
  readonly cookie: string;
  readonly csrfToken: string;
  readonly userId: string;
}
interface Course {
  readonly courseId: string;
  readonly courseVersion: number;
  readonly publishedRevisionId: string;
}
interface Draft {
  readonly courseId: string;
  readonly courseVersion: number;
  readonly revisionId: string;
}
interface LockRow {
  readonly pid: number;
  readonly query: string;
  readonly wait_event_type: string | null;
  readonly blocking_pids: readonly number[];
}
interface HistoryTransitionRow {
  readonly transition_kind: string;
}
type CatalogCapability = 'instructor' | 'content_moderator';
type ReviewClassification = 'MINOR' | 'ADDITIVE' | 'SUBSTANTIAL';

describe('Catalog later publication concurrency', () => {
  let app: INestApplication;
  let observer: DataSource;
  let plan: IsolatedPostgresPlan;
  let cleanup: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    plan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(randomBytes(32).toString('hex'), await loopbackPort()),
    );
    activePlan = plan;
    const run = await startIsolatedPostgres(plan);
    cleanup = (): Promise<void> => run.cleanup();
    await run.migrate({ createDataSource: createIdentityDataSource });
    applyEnvironment(plan);
    observer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await observer.initialize();
    activeObserver = observer;
  });

  beforeEach(async () => {
    app = await createApplication();
  });
  afterEach(async () => {
    await app?.close();
  });
  afterAll(async () => {
    await observer?.destroy();
    await cleanup?.();
  });

  it('serializes L4 and R2 behind an observed Course lock and retains one durable order', async () => {
    const instructor = await createActor(app, 'instructor');
    const firstModerator = await createActor(app, 'content_moderator');
    const secondModerator = await createActor(app, 'content_moderator');
    const initial = await publishInitial(app, instructor, firstModerator);
    const firstMinor = await acceptLater(app, instructor, firstModerator, initial, 'MINOR');
    const publishedMinor = await publish(app, firstModerator, firstMinor);
    const nextDraft = await acceptLater(app, instructor, firstModerator, publishedMinor, 'MINOR');
    const other = await createApplication();
    const locker = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await locker.initialize();
    const runner = locker.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    let first: Promise<Response> | undefined;
    let second: Promise<Response> | undefined;
    let released = false;
    try {
      const pid = await backendPid(runner);
      await runner.query(
        `SELECT id FROM "${plan.schemaName}".catalog_courses WHERE id = $1 FOR UPDATE`,
        [initial.courseId],
      );
      first = dispatchPublish(app, secondModerator, nextDraft).then((response) => response);
      await waitForCourseWaiters(observer, pid, 1);
      second = dispatchRollback(other, firstModerator, publishedMinor).then((response) => response);
      await waitForCourseWaiters(observer, pid, 2);
      await runner.commitTransaction();
      released = true;
      const responses = await Promise.all([first, second]);
      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      const state = await observer.query(
        `SELECT current_published_revision_id, course_version FROM "${plan.schemaName}".catalog_courses WHERE id = $1`,
        [initial.courseId],
      );
      const histories = await observer.query(
        `SELECT transition_kind, course_version FROM "${plan.schemaName}".catalog_course_publication_history WHERE course_id = $1 ORDER BY course_version`,
        [initial.courseId],
      );
      expect(state).toEqual([
        {
          current_published_revision_id: nextDraft.revisionId,
          course_version: nextDraft.courseVersion + 1,
        },
      ]);
      expect(histories.map((row: HistoryTransitionRow) => row.transition_kind)).toEqual([
        'FIRST_PUBLICATION',
        'LATER_PUBLICATION',
        'LATER_PUBLICATION',
      ]);
    } finally {
      if (!released && runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
      await locker.destroy();
      await other.close();
      await Promise.allSettled([first, second].filter(isResponsePromise));
    }
  });

  it('serializes L4 and P4 and rolls back a late visibility carry failure without partial publication', async () => {
    const instructor = await createActor(app, 'instructor');
    const firstModerator = await createActor(app, 'content_moderator');
    const secondModerator = await createActor(app, 'content_moderator');
    const initial = await publishInitial(app, instructor, firstModerator);
    const draft = await acceptLater(app, instructor, firstModerator, initial, 'MINOR');
    const other = await createApplication();
    const locker = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await locker.initialize();
    const runner = locker.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    let publication: Promise<Response> | undefined;
    let visibility: Promise<Response> | undefined;
    let released = false;
    try {
      const pid = await backendPid(runner);
      await runner.query(
        `SELECT id FROM "${plan.schemaName}".catalog_courses WHERE id = $1 FOR UPDATE`,
        [initial.courseId],
      );
      publication = dispatchPublish(app, firstModerator, draft).then((response) => response);
      await waitForCourseWaiters(observer, pid, 1);
      visibility = dispatchVisibility(
        other,
        secondModerator,
        initial.courseId,
        initial.courseVersion,
      ).then((response) => response);
      await waitForCourseWaiters(observer, pid, 2);
      await runner.commitTransaction();
      released = true;
      const responses = await Promise.all([publication, visibility]);
      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      const course = await observer.query(
        `SELECT current_published_revision_id, course_version FROM "${plan.schemaName}".catalog_courses WHERE id = $1`,
        [initial.courseId],
      );
      expect(course).toEqual([
        {
          current_published_revision_id: draft.revisionId,
          course_version: draft.courseVersion + 1,
        },
      ]);
    } finally {
      if (!released && runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
      await locker.destroy();
      await other.close();
      await Promise.allSettled([publication, visibility].filter(isResponsePromise));
    }
    const removeFailure = await installCarryFailure();
    try {
      const before = await observer.query(
        `SELECT current_published_revision_id, course_version FROM "${plan.schemaName}".catalog_courses WHERE id = $1`,
        [initial.courseId],
      );
      const beforeHistory = await observer.query(
        `SELECT id, published_revision_id, course_version FROM "${plan.schemaName}".catalog_course_publication_history WHERE course_id = $1 ORDER BY course_version`,
        [initial.courseId],
      );
      const beforeVisibility = await observer.query(
        `SELECT course_version, listing_state, restriction_scope, current_event_id FROM "${plan.schemaName}".catalog_course_public_visibility_states WHERE course_id = $1`,
        [initial.courseId],
      );
      const current = before[0];
      if (
        typeof current?.current_published_revision_id !== 'string' ||
        typeof current?.course_version !== 'number'
      ) {
        throw new Error('Expected current publication for failure injection.');
      }
      const failingDraft = await acceptLater(
        app,
        instructor,
        firstModerator,
        {
          courseId: initial.courseId,
          courseVersion: current.course_version,
          publishedRevisionId: current.current_published_revision_id,
        },
        'MINOR',
      );
      await dispatchPublish(app, firstModerator, failingDraft).expect(500);
      const after = await observer.query(
        `SELECT current_published_revision_id, course_version FROM "${plan.schemaName}".catalog_courses WHERE id = $1`,
        [initial.courseId],
      );
      expect(after).toEqual(before);
      await expect(
        observer.query(
          `SELECT id, published_revision_id, course_version FROM "${plan.schemaName}".catalog_course_publication_history WHERE course_id = $1 ORDER BY course_version`,
          [initial.courseId],
        ),
      ).resolves.toEqual(beforeHistory);
      await expect(
        observer.query(
          `SELECT course_version, listing_state, restriction_scope, current_event_id FROM "${plan.schemaName}".catalog_course_public_visibility_states WHERE course_id = $1`,
          [initial.courseId],
        ),
      ).resolves.toEqual(beforeVisibility);
    } finally {
      await removeFailure();
    }
  });
});

async function createApplication(): Promise<INestApplication> {
  const value = await NestFactory.create(AppModule, { abortOnError: false, logger: false });
  configureApplication(value);
  await value.init();
  return value;
}
async function createActor(
  application: INestApplication,
  capability: CatalogCapability,
): Promise<Actor> {
  const bootstrap = await csrf(application);
  const email = `race-${randomBytes(8).toString('hex')}@example.test`;
  await request(application.getHttpServer())
    .post('/api/v1/auth/register')
    .set('Origin', ORIGIN)
    .set('Cookie', bootstrap.cookie)
    .set('X-CSRF-Token', bootstrap.csrfToken)
    .send({ email, password: PASSWORD })
    .expect(201);
  const loginBoot = await csrf(application);
  const login = await request(application.getHttpServer())
    .post('/api/v1/auth/login')
    .set('Origin', ORIGIN)
    .set('Cookie', loginBoot.cookie)
    .set('X-CSRF-Token', loginBoot.csrfToken)
    .send({ email, password: PASSWORD })
    .expect(200);
  const cookie = cookieOf(login);
  const rows = await activeObserver.query(
    `SELECT id FROM "${activePlan.schemaName}".identity_users WHERE normalized_email = $1`,
    [email],
  );
  const userId = rows[0]?.id;
  if (typeof userId !== 'string') throw new Error('Expected user.');
  await activeObserver.query(
    `INSERT INTO "${activePlan.schemaName}".identity_access_capabilities (user_id, capability, active) VALUES ($1, $2, true)`,
    [userId, capability],
  );
  return { cookie, csrfToken: (await csrf(application, cookie)).csrfToken, userId };
}
async function publishInitial(
  application: INestApplication,
  instructor: Actor,
  moderator: Actor,
): Promise<Course> {
  const created = await post(application, instructor, '/api/v1/courses')
    .send(snapshot())
    .expect(201);
  const data = created.body.data;
  await post(
    application,
    instructor,
    `/api/v1/courses/${data.courseId}/revisions/${data.currentInitialCandidateId}/submit`,
  )
    .send({})
    .expect(200);
  await post(
    application,
    moderator,
    `/api/v1/moderation/courses/${data.courseId}/revisions/${data.currentInitialCandidateId}/review`,
  )
    .send({ decision: 'ACCEPT' })
    .expect(200);
  const result = await post(
    application,
    moderator,
    `/api/v1/moderation/courses/${data.courseId}/revisions/${data.currentInitialCandidateId}/publish`,
  )
    .send({ expectedCourseVersion: data.courseVersion })
    .expect(200);
  return courseOf(result);
}
async function acceptLater(
  application: INestApplication,
  instructor: Actor,
  moderator: Actor,
  source: Course,
  kind: ReviewClassification,
): Promise<Draft> {
  const requested = await post(
    application,
    instructor,
    `/api/v1/courses/${source.courseId}/revisions`,
  )
    .send({ ...snapshot(), basePublishedRevisionId: source.publishedRevisionId })
    .expect(201);
  const revisionId = requested.body.data?.revisionId;
  if (typeof revisionId !== 'string') throw new Error('Expected revision.');
  await post(
    application,
    instructor,
    `/api/v1/courses/${source.courseId}/revisions/${revisionId}/submit`,
  )
    .send({})
    .expect(200);
  await post(
    application,
    moderator,
    `/api/v1/moderation/courses/${source.courseId}/revisions/${revisionId}/review`,
  )
    .send({ decision: 'ACCEPT', resolvedClassification: kind, reason: null })
    .expect(200);
  return { courseId: source.courseId, courseVersion: source.courseVersion, revisionId };
}
async function publish(
  application: INestApplication,
  moderator: Actor,
  draft: Draft,
): Promise<Course> {
  return courseOf(await dispatchPublish(application, moderator, draft).expect(200));
}
function dispatchPublish(application: INestApplication, moderator: Actor, draft: Draft) {
  return post(
    application,
    moderator,
    `/api/v1/moderation/courses/${draft.courseId}/revisions/${draft.revisionId}/publish`,
  ).send({ expectedCourseVersion: draft.courseVersion });
}
function dispatchRollback(application: INestApplication, moderator: Actor, course: Course) {
  return post(
    application,
    moderator,
    `/api/v1/moderation/courses/${course.courseId}/minor-corrections/${course.publishedRevisionId}/rollback`,
  ).send({ expectedCourseVersion: course.courseVersion, reason: null });
}
function dispatchVisibility(
  application: INestApplication,
  moderator: Actor,
  courseId: string,
  expectedCourseVersion: number,
) {
  return post(
    application,
    moderator,
    `/api/v1/moderation/courses/${courseId}/public-visibility`,
  ).send({ action: 'UNLIST', expectedCourseVersion });
}
function post(application: INestApplication, actor: Actor, path: string) {
  return request(application.getHttpServer())
    .post(path)
    .set('Origin', ORIGIN)
    .set('Cookie', actor.cookie)
    .set('X-CSRF-Token', actor.csrfToken);
}
function snapshot() {
  return {
    title: 'Race source',
    description: null,
    price: { amount: 0, currency: 'USD' },
    lessons: [{ title: 'Lesson', order: 0, contentProvenanceId: null }],
  };
}
function courseOf(response: Response): Course {
  const data = response.body.data;
  if (
    typeof data?.courseId !== 'string' ||
    typeof data?.courseVersion !== 'number' ||
    typeof data?.publishedRevisionId !== 'string'
  )
    throw new Error('Expected publication.');
  return {
    courseId: data.courseId,
    courseVersion: data.courseVersion,
    publishedRevisionId: data.publishedRevisionId,
  };
}
async function csrf(
  application: INestApplication,
  cookie?: string,
): Promise<{ cookie: string; csrfToken: string }> {
  const result = await request(application.getHttpServer())
    .get('/api/v1/auth/csrf')
    .set('Origin', ORIGIN)
    .set('Cookie', cookie ?? '')
    .expect(200);
  return { cookie: cookie ?? cookieOf(result), csrfToken: tokenOf(result) };
}
function cookieOf(response: Response): string {
  const cookie = response.headers['set-cookie']?.[0]?.split(';')[0];
  if (typeof cookie !== 'string') throw new Error('Expected cookie.');
  return cookie;
}
function tokenOf(response: Response): string {
  const token = response.body.data?.csrfToken;
  if (typeof token !== 'string') throw new Error('Expected token.');
  return token;
}
async function backendPid(runner: QueryRunner): Promise<number> {
  const rows = await runner.query('SELECT pg_backend_pid() AS pid');
  if (typeof rows[0]?.pid !== 'number') throw new Error('Expected PID.');
  return rows[0].pid;
}
async function waitForCourseWaiters(
  source: DataSource,
  lockerPid: number,
  required: number,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const rows: readonly LockRow[] = await source.query(
      `SELECT pid, query, wait_event_type, pg_blocking_pids(pid) AS blocking_pids FROM pg_stat_activity WHERE datname = current_database() AND pid <> $1`,
      [lockerPid],
    );
    const waiters = rows.filter(
      (row) =>
        row.wait_event_type === 'Lock' &&
        row.query.replaceAll('"', '').toLowerCase().includes('catalog_courses') &&
        hasPath(row.pid, rows, lockerPid),
    );
    if (waiters.length >= required) return;
    await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  throw new Error(`Expected ${required} Course waiters.`);
}
function hasPath(pid: number, rows: readonly LockRow[], lockerPid: number): boolean {
  const pending = [...(rows.find((row) => row.pid === pid)?.blocking_pids ?? [])];
  const seen = new Set<number>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === lockerPid) return true;
    if (current === undefined || seen.has(current)) continue;
    seen.add(current);
    pending.push(...(rows.find((row) => row.pid === current)?.blocking_pids ?? []));
  }
  return false;
}
async function installCarryFailure(): Promise<() => Promise<void>> {
  const fn = 'catalog_test_later_carry_failure';
  const trigger = 'trg_catalog_test_later_carry_failure';
  await activeObserver.query(
    `CREATE FUNCTION "${activePlan.schemaName}".${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'controlled later carry failure' USING ERRCODE = 'P0001'; END $$`,
  );
  await activeObserver.query(
    `CREATE TRIGGER ${trigger} BEFORE UPDATE ON "${activePlan.schemaName}".catalog_course_public_visibility_states FOR EACH ROW EXECUTE FUNCTION "${activePlan.schemaName}".${fn}()`,
  );
  return async () => {
    await activeObserver.query(
      `DROP TRIGGER IF EXISTS ${trigger} ON "${activePlan.schemaName}".catalog_course_public_visibility_states`,
    );
    await activeObserver.query(`DROP FUNCTION IF EXISTS "${activePlan.schemaName}".${fn}()`);
  };
}
function isResponsePromise(value: Promise<Response> | undefined): value is Promise<Response> {
  return value !== undefined;
}
async function loopbackPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close((error) => {
        if (error !== undefined || address === null || typeof address === 'string')
          reject(error ?? new Error('Expected address.'));
        else resolvePort(address.port);
      });
    });
  });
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
