import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import type { INestApplication, Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import request, { type Response, type Test } from 'supertest';
import { DataSource, type EntityManager, type QueryRunner } from 'typeorm';

import { AddLearningDirectFreeAcquisitions1762214400000 } from '../../src/migrations/1762214400000-add-learning-direct-free-acquisitions';
import { TypeOrmCatalogPublicVisibilityRepository } from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-catalog-authoring.repository';
import {
  createIdentityDatabaseOptions,
  createIdentityDataSource,
} from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import { allocateLoopbackPort } from '../fixtures/catalog-publication-lock.fixture';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  type IsolatedPostgresMigrationFactory,
  type IsolatedPostgresRun,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';

export const LEARNING_ORIGIN = 'http://localhost:4200';

export interface LearningDatabase {
  readonly source: DataSource;
  readonly schema: string;
  close(): Promise<void>;
}

export interface LearningActor {
  readonly id: string;
  readonly cookie: string;
  readonly csrf: string;
}

export interface FixtureLesson {
  readonly id: string;
  readonly title: string;
  readonly order: number;
  readonly provenance?: string;
}

export interface FixtureCourse {
  readonly id: string;
  readonly ownerId: string;
  readonly revisionId: string;
  readonly version: number;
  readonly rootId: string;
  readonly lessons: readonly FixtureLesson[];
}

type LaterKind = 'MINOR' | 'ADDITIVE' | 'SUBSTANTIAL';

export interface FixtureCapture {
  readonly acquisitionId: string;
  readonly learnerId: string;
  readonly courseId: string;
  readonly acquiredCourseRevisionId: string;
  readonly capturedOrderId: string;
  readonly capturedAttemptReservationId: string;
  readonly capturedAt: string;
}

interface IdentitySession {
  readonly cookie: string;
  readonly csrf: string;
}

interface LockTrace {
  readonly blockers: readonly number[];
  readonly pid: number;
  readonly sql: string;
}

type QueryArgs = [sql: string, parameters?: unknown[], useStructuredResult?: boolean];

interface ObservedQueryRunner {
  query(...args: QueryArgs): Promise<unknown>;
}

export interface TestLatch {
  readonly reached: Promise<void>;
  pause(): Promise<void>;
  release(): void;
}

export function testLatch(): TestLatch {
  let signalReached = (): void => undefined;
  let signalRelease = (): void => undefined;
  const reached = new Promise<void>((resolve) => {
    signalReached = resolve;
  });
  const released = new Promise<void>((resolve) => {
    signalRelease = resolve;
  });
  return {
    reached,
    pause: async (): Promise<void> => {
      signalReached();
      await released;
    },
    release: (): void => signalRelease(),
  };
}

export async function awaitTestLatch(latch: TestLatch, operation: Promise<unknown>): Promise<void> {
  const timer = new AbortController();
  try {
    await Promise.race([
      latch.reached,
      operation.then(() => {
        throw new Error('The operation finished before the database latch.');
      }),
      delay(5000, undefined, { signal: timer.signal }).then(() => {
        throw new Error('Expected operation to reach the database latch.');
      }),
    ]);
  } finally {
    timer.abort();
  }
}

export function afterRunnerQuery(
  runner: QueryRunner,
  observe: (sql: string, parameters: readonly unknown[]) => Promise<void> | void,
): jest.SpyInstance {
  const target: ObservedQueryRunner = runner;
  const query = target.query.bind(target);
  return jest.spyOn(target, 'query').mockImplementation(async (...args) => {
    const result = await query(...args);
    await observe(args[0].replaceAll('"', '').toLowerCase(), args[1] ?? []);
    return result;
  });
}

export async function releaseLearningRunner(runner: QueryRunner): Promise<void> {
  try {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
  } finally {
    if (!runner.isReleased) await runner.release();
  }
}

export function beforeRunnerQuery(
  runner: QueryRunner,
  observe: (sql: string, parameters: readonly unknown[]) => Promise<void> | void,
): jest.SpyInstance {
  const target: ObservedQueryRunner = runner;
  const query = target.query.bind(target);
  return jest.spyOn(target, 'query').mockImplementation(async (...args) => {
    await observe(args[0].replaceAll('"', '').toLowerCase(), args[1] ?? []);
    return query(...args);
  });
}

export function startLearningDatabaseAtDirectFreeMigration(): Promise<LearningDatabase> {
  return startLearningDatabase({
    createDataSource(options): DataSource {
      const database = createIdentityDatabaseOptions(options);
      if (!Array.isArray(database.migrations)) {
        throw new Error('Expected ordered identity migrations.');
      }
      const cutoff = database.migrations.indexOf(AddLearningDirectFreeAcquisitions1762214400000);
      if (cutoff === -1) {
        throw new Error('Expected the registered Learning Direct Free migration.');
      }
      return new DataSource({ ...database, migrations: database.migrations.slice(0, cutoff + 1) });
    },
  });
}

export async function startLearningDatabase(
  factory: IsolatedPostgresMigrationFactory = { createDataSource: createIdentityDataSource },
): Promise<LearningDatabase> {
  const plan = createIsolatedPostgresPlan(
    createIsolatedPostgresEnvironment(
      randomBytes(32).toString('hex'),
      await allocateLoopbackPort(),
    ),
  );
  const source = factory.createDataSource(createIsolatedPostgresDatabaseOptions(plan));
  const run = await startIsolatedPostgres(plan);
  try {
    await run.migrate(factory);
    await source.initialize();
    return {
      source,
      schema: databaseSchema(source),
      close: () => closeLearningDatabase(run, source),
    };
  } catch (error) {
    await closeLearningDatabase(run, source);
    throw error;
  }
}

export async function startLearningApplication(
  source: DataSource,
  module: Type,
  configure?: (app: INestApplication) => void,
): Promise<INestApplication> {
  databaseSchema(source);
  const options = source.options;
  if (options.type !== 'postgres' || typeof options.password !== 'string') {
    throw new Error('Learning application fixtures require disposable PostgreSQL options.');
  }
  jest.replaceProperty(process, 'env', {
    ...process.env,
    NODE_ENV: 'test',
    CORS_ALLOWED_ORIGINS: LEARNING_ORIGIN,
    IDENTITY_THROTTLE_HMAC_SECRET: randomBytes(32).toString('base64url'),
    DATABASE_HOST: options.host,
    DATABASE_PORT: String(options.port),
    DATABASE_USERNAME: options.username,
    DATABASE_PASSWORD: options.password,
    DATABASE_NAME: options.database,
    DATABASE_SCHEMA: options.schema,
  });
  const app = await NestFactory.create(module, { abortOnError: false, logger: false });
  try {
    configure?.(app);
    await app.init();
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
}

async function closeLearningDatabase(run: IsolatedPostgresRun, source: DataSource): Promise<void> {
  try {
    if (source.isInitialized) await source.destroy();
  } finally {
    await run.cleanup();
  }
}

export function databaseSchema(source: DataSource): string {
  const options = source.options;
  const schema = options.type === 'postgres' ? options.schema : undefined;
  if (schema === undefined || !/^identityit[a-f0-9]{24}_schema$/u.test(schema)) {
    throw new Error('Learning fixtures require the disposable PostgreSQL schema.');
  }
  return `"${schema}"`;
}

export async function authenticateLearningActor(
  app: INestApplication,
  source: DataSource,
): Promise<LearningActor> {
  const email = `learning-${randomUUID()}@example.test`;
  const password = 'Synthetic-Learning-Test7!';
  const client = request(app.getHttpServer());
  const register = sessionFrom(await client.get('/api/v1/auth/csrf').expect(200));
  await withIdentity(client.post('/api/v1/auth/register'), register)
    .send({ email, password })
    .expect(201);
  const login = sessionFrom(await client.get('/api/v1/auth/csrf').expect(200));
  const loginResponse = await withIdentity(client.post('/api/v1/auth/login'), login)
    .send({ email, password })
    .expect(200);
  const cookie = cookieFrom(loginResponse);
  const csrfResponse = await client.get('/api/v1/auth/csrf').set('Cookie', cookie).expect(200);
  const rows: readonly { id: string }[] = await source.query(
    `SELECT id FROM ${databaseSchema(source)}.identity_users WHERE normalized_email = $1`,
    [email],
  );
  const actor = rows[0];
  if (actor === undefined) throw new Error('Expected the registered Learning actor.');
  return { id: actor.id, cookie, csrf: csrfFrom(csrfResponse) };
}

function sessionFrom(response: Response): IdentitySession {
  return { cookie: cookieFrom(response), csrf: csrfFrom(response) };
}

function cookieFrom(response: Response): string {
  const cookie: unknown = response.headers['set-cookie'];
  const value: unknown = Array.isArray(cookie) ? cookie[0] : cookie;
  const pair = typeof value === 'string' ? value.split(';')[0] : undefined;
  if (pair === undefined) throw new Error('Expected a test session cookie.');
  return pair;
}

function csrfFrom(response: Response): string {
  const csrf: unknown = response.body.data.csrfToken;
  if (typeof csrf !== 'string') throw new Error('Expected a test CSRF receipt.');
  return csrf;
}

export function withIdentity(test: Test, session: IdentitySession): Test {
  return test
    .set('Origin', LEARNING_ORIGIN)
    .set('Cookie', session.cookie)
    .set('X-CSRF-Token', session.csrf);
}

export function progressPath(enrollmentTarget: string, lessonId: string): string {
  return `/api/v1/learning/enrollments/${enrollmentTarget}/lessons/${lessonId}/progress`;
}

export function curriculumPath(enrollmentTarget: string): string {
  return `/api/v1/learning/enrollments/${enrollmentTarget}/curriculum`;
}

export function captureFor(learnerId: string, course: FixtureCourse): FixtureCapture {
  return {
    acquisitionId: randomUUID(),
    learnerId,
    courseId: course.id,
    acquiredCourseRevisionId: course.revisionId,
    capturedOrderId: randomUUID(),
    capturedAttemptReservationId: randomUUID(),
    capturedAt: '2026-12-12T00:00:00.123Z',
  };
}

export async function insertIdentity(manager: EntityManager, schema: string): Promise<string> {
  const id = randomUUID();
  await manager.query(
    `INSERT INTO ${schema}.identity_users (id, normalized_email, password_hash, created_at, updated_at)
     VALUES ($1, $2, 'test-hash', clock_timestamp(), clock_timestamp())`,
    [id, `learning-fixture-${id}@example.test`],
  );
  return id;
}

// Assembly deliberately bypasses Catalog's authoring workflows while keeping their database
// constraints and publication facts. The Learning entry points read these fixtures as real rows.
export async function publishInitialFixture(
  source: DataSource,
  lessons: readonly FixtureLesson[],
): Promise<FixtureCourse> {
  const id = randomUUID();
  const revisionId = randomUUID();
  const schema = databaseSchema(source);
  return source.transaction(async (manager) => {
    const ownerId = await insertIdentity(manager, schema);
    const course = { id, ownerId, revisionId, version: 1, rootId: revisionId, lessons };
    await manager.query(
      `INSERT INTO ${schema}.catalog_courses (id, owner_id, course_version) VALUES ($1, $2, 0)`,
      [id, ownerId],
    );
    await manager.query(
      `INSERT INTO ${schema}.catalog_course_revisions
        (id, course_id, revision_number, initial_generation, kind, lifecycle, title, price_amount, price_currency)
       VALUES ($1, $2, 1, 1, 'INITIAL', 'DRAFT', 'Learning fixture', 1000, 'USD')`,
      [revisionId, id],
    );
    await recordPublication(manager, schema, course, null);
    return course;
  });
}

export async function publishLaterFixture(
  source: DataSource,
  previous: FixtureCourse,
  kind: LaterKind,
  lessons: readonly FixtureLesson[],
): Promise<FixtureCourse> {
  const revisionId = randomUUID();
  const version = previous.version + 1;
  const course = { ...previous, revisionId, version, lessons };
  const schema = databaseSchema(source);
  await source.transaction(async (manager) => {
    await manager.query(
      `INSERT INTO ${schema}.catalog_course_revisions
        (id, course_id, revision_number, kind, lifecycle, source_revision_id, base_course_version,
         minor_lineage_root_revision_id, title, price_amount, price_currency)
       VALUES ($1, $2, $3, $4, 'DRAFT', $5, $6, $7, 'Learning successor', 1000, 'USD')`,
      [
        revisionId,
        course.id,
        version,
        kind,
        previous.revisionId,
        previous.version,
        previous.rootId,
      ],
    );
    await recordPublication(manager, schema, course, previous.revisionId);
  });
  return course;
}

export async function unrecordedAcquiredFixture(
  source: DataSource,
  current: FixtureCourse,
): Promise<FixtureCourse> {
  const revisionId = randomUUID();
  const schema = databaseSchema(source);
  await source.transaction(async (manager) => {
    await manager.query(
      `INSERT INTO ${schema}.catalog_course_revisions
         (id, course_id, revision_number, kind, lifecycle, source_revision_id, base_course_version,
          minor_lineage_root_revision_id, title, price_amount, price_currency)
        VALUES ($1, $2, $3, 'MINOR', 'ACCEPTED', $4, $5, $6, 'Unrecorded Learning fixture', 1000, 'USD')`,
      [
        revisionId,
        current.id,
        current.version + 1,
        current.revisionId,
        current.version,
        current.rootId,
      ],
    );
    await manager.query(
      `INSERT INTO ${schema}.catalog_course_revision_membership_seals (course_revision_id) VALUES ($1)`,
      [revisionId],
    );
  });
  return { ...current, revisionId, lessons: [] };
}

async function recordPublication(
  manager: EntityManager,
  schema: string,
  course: FixtureCourse,
  previousId: string | null,
): Promise<void> {
  const history = randomUUID();
  for (const lesson of course.lessons) {
    const provenance = lesson.provenance ?? null;
    await manager.query(
      `INSERT INTO ${schema}.catalog_course_revision_lessons
        (course_revision_id, stable_lesson_id, title, lesson_order, content_provenance_id, media_source_kind)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        course.revisionId,
        lesson.id,
        lesson.title,
        lesson.order,
        provenance,
        provenance === null ? null : 'TEXT',
      ],
    );
  }
  await manager.query(
    `UPDATE ${schema}.catalog_course_revisions SET lifecycle = 'ACCEPTED' WHERE id = $1`,
    [course.revisionId],
  );
  await manager.query(
    `UPDATE ${schema}.catalog_courses SET current_published_revision_id = $2, course_version = $3 WHERE id = $1`,
    [course.id, course.revisionId, course.version],
  );
  await manager.query(
    `INSERT INTO ${schema}.catalog_course_publication_history
      (id, course_id, published_revision_id, previous_published_revision_id, published_by_id, course_version, transition_kind)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      history,
      course.id,
      course.revisionId,
      previousId,
      course.ownerId,
      course.version,
      previousId === null ? 'FIRST_PUBLICATION' : 'LATER_PUBLICATION',
    ],
  );
  if (previousId === null) {
    await manager.query(
      `INSERT INTO ${schema}.catalog_course_public_listings (course_id, publication_history_id) VALUES ($1, $2)`,
      [course.id, history],
    );
    await manager.query(
      `INSERT INTO ${schema}.catalog_course_public_visibility_states
         (course_id, listing_state, listing_reason, restriction_scope, restriction_reason,
          course_version, marker_history_id, source_kind)
       VALUES ($1, 'LISTED', 'NONE', 'NONE', 'NONE', 1, $2, 'INITIAL_MARKER')`,
      [course.id, history],
    );
    return;
  }
  await manager.query(
    `UPDATE ${schema}.catalog_course_public_visibility_states SET course_version = $2 WHERE course_id = $1`,
    [course.id, course.version],
  );
}

export async function restrictLearningCourse(
  manager: EntityManager,
  course: FixtureCourse,
  affectedStableLessonIds: readonly string[] = [],
): Promise<void> {
  const restriction = await new TypeOrmCatalogPublicVisibilityRepository(manager).change({
    actorId: course.ownerId,
    courseId: course.id,
    action:
      affectedStableLessonIds.length === 0 ? 'RESTRICT_WHOLE_COURSE' : 'RESTRICT_AFFECTED_LESSONS',
    expectedCourseVersion: course.version,
    restrictionReason: 'SIGNIFICANT_ERROR',
    affectedStableLessonIds,
  });
  if (restriction.kind !== 'visibility_changed') throw new Error('Expected Catalog restriction.');
}

export async function expectDatabaseBlock(
  observer: DataSource,
  waiterPid: number | null,
  blockerPid: number,
  query: RegExp,
): Promise<number> {
  expect(waiterPid).not.toBe(blockerPid);
  const until = Date.now() + 5000;
  do {
    const rows: readonly LockTrace[] = await observer.query(
      `SELECT pid, query AS sql, pg_blocking_pids(pid) AS blockers FROM pg_stat_activity
       WHERE datname = current_database() AND ($1::int IS NULL OR pid = $1) AND wait_event_type = 'Lock'`,
      [waiterPid],
    );
    const state = rows.find(
      (row) =>
        row.blockers.includes(blockerPid) && query.test(row.sql.replaceAll('"', '').toLowerCase()),
    );
    if (state !== undefined) {
      expect(state.pid).not.toBe(blockerPid);
      return state.pid;
    }
    await delay(25);
  } while (Date.now() < until);
  throw new Error(`Expected PostgreSQL backend ${waiterPid} to wait on ${blockerPid} at ${query}.`);
}
