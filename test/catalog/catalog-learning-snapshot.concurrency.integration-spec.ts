import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';

import { DataSource, QueryRunner } from 'typeorm';

import { TypeOrmCatalogLearningSnapshotFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-learning-snapshot.factory';
import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  IsolatedPostgresPlan,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';

interface CourseFixture {
  readonly courseId: string;
  readonly ownerId: string;
  readonly revisionId: string;
}

interface LockActivity {
  readonly blockingPids: readonly number[];
  readonly pid: number;
  readonly query: string;
  readonly waitEventType: string | null;
}

describe('Catalog Learning snapshot Course lock', () => {
  let cleanup: (() => Promise<void>) | undefined;
  let plan: IsolatedPostgresPlan;
  let observer: DataSource;

  beforeAll(async () => {
    plan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(randomBytes(32).toString('hex'), await loopbackPort()),
    );
    const run = await startIsolatedPostgres(plan);
    cleanup = (): Promise<void> => run.cleanup();
    await run.migrate({ createDataSource: createIdentityDataSource });
    observer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await observer.initialize();
  });

  afterAll(async () => {
    try {
      await observer?.destroy();
    } finally {
      await cleanup?.();
    }
  });

  it('holds Course lock after unavailable visibility facts until a first-state writer rechecks it', async () => {
    const fixture = await insertPublishedCourseWithoutVisibilityState(observer, plan.schemaName);
    const reader = observer.createQueryRunner();
    const writer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    let writerTask: Promise<void> | undefined;
    let writerError: unknown;
    let readerReleased = false;

    await reader.connect();
    await reader.startTransaction();
    await writer.initialize();
    try {
      await expect(
        TypeOrmCatalogLearningSnapshotFactory.withManager(reader.manager).snapshot.resolve({
          actorId: randomUUID(),
          courseId: fixture.courseId,
          acquiredCourseRevisionId: fixture.revisionId,
        }),
      ).resolves.toBeNull();

      const readerPid = await backendPid(reader);
      writerTask = createFirstVisibilityState(writer, plan.schemaName, fixture);
      void writerTask.catch((error: unknown) => {
        writerError = error;
      });
      await expectFirstStateWriterWaiter(observer, readerPid, () => writerError);

      await reader.commitTransaction();
      readerReleased = true;
      await writerTask;

      await expect(
        observer.query(
          `SELECT restriction_scope, source_kind FROM "${plan.schemaName}".catalog_course_public_visibility_states WHERE course_id = $1`,
          [fixture.courseId],
        ),
      ).resolves.toEqual([{ restriction_scope: 'NONE', source_kind: 'INITIAL_MARKER' }]);
    } finally {
      if (!readerReleased && reader.isTransactionActive) await reader.rollbackTransaction();
      await reader.release();
      await writerTask?.catch(() => undefined);
      await writer.destroy();
    }
  });
});

async function createFirstVisibilityState(
  source: DataSource,
  schema: string,
  fixture: CourseFixture,
): Promise<void> {
  const runner = source.createQueryRunner();
  await runner.connect();
  await runner.startTransaction();
  try {
    const course = await runner.query(
      `SELECT id, course_version FROM "${schema}".catalog_courses WHERE id = $1 FOR UPDATE`,
      [fixture.courseId],
    );
    const existing = await runner.query(
      `SELECT course_id FROM "${schema}".catalog_course_public_visibility_states WHERE course_id = $1`,
      [fixture.courseId],
    );
    if (course.length !== 1 || existing.length !== 0)
      throw new Error('Expected first visibility-state write.');
    const history = await runner.query(
      `SELECT id FROM "${schema}".catalog_course_publication_history WHERE course_id = $1 AND published_revision_id = $2`,
      [fixture.courseId, fixture.revisionId],
    );
    if (history.length !== 1) throw new Error('Expected publication history.');
    await runner.query(
      `INSERT INTO "${schema}".catalog_course_public_visibility_states
         (course_id, listing_state, listing_reason, restriction_scope, restriction_reason,
          course_version, marker_history_id, source_kind)
       VALUES ($1, 'LISTED', 'NONE', 'NONE', 'NONE', $2, $3, 'INITIAL_MARKER')`,
      [fixture.courseId, course[0].course_version, history[0].id],
    );
    await runner.commitTransaction();
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
  }
}

async function insertPublishedCourseWithoutVisibilityState(
  source: DataSource,
  schema: string,
): Promise<CourseFixture> {
  const ownerId = randomUUID();
  const courseId = randomUUID();
  const revisionId = randomUUID();
  const historyId = randomUUID();
  const lessonId = randomUUID();
  const quoted = `"${schema}"`;
  await source.query(
    `INSERT INTO ${quoted}.identity_users (id, normalized_email, password_hash, created_at, updated_at)
     VALUES ($1, $2, 'test-hash', clock_timestamp(), clock_timestamp())`,
    [ownerId, `owner-${ownerId}@example.test`],
  );
  await source.query(
    `INSERT INTO ${quoted}.catalog_courses (id, owner_id, course_version) VALUES ($1, $2, 0)`,
    [courseId, ownerId],
  );
  await source.query(
    `INSERT INTO ${quoted}.catalog_course_revisions
       (id, course_id, revision_number, initial_generation, kind, lifecycle, title, price_amount, price_currency)
     VALUES ($1, $2, 1, 1, 'INITIAL', 'DRAFT', 'locked course', 0, 'USD')`,
    [revisionId, courseId],
  );
  await source.query(
    `INSERT INTO ${quoted}.catalog_course_revision_lessons
       (course_revision_id, stable_lesson_id, title, lesson_order) VALUES ($1, $2, 'Lesson', 0)`,
    [revisionId, lessonId],
  );
  await source.query(
    `UPDATE ${quoted}.catalog_course_revisions SET lifecycle = 'ACCEPTED' WHERE id = $1`,
    [revisionId],
  );
  await source.query(
    `UPDATE ${quoted}.catalog_courses SET current_published_revision_id = $2, course_version = 1 WHERE id = $1`,
    [courseId, revisionId],
  );
  await source.query(
    `INSERT INTO ${quoted}.catalog_course_publication_history
       (id, course_id, published_revision_id, published_by_id, course_version, transition_kind)
     VALUES ($1, $2, $3, $4, 1, 'FIRST_PUBLICATION')`,
    [historyId, courseId, revisionId, ownerId],
  );
  await source.query(
    `INSERT INTO ${quoted}.catalog_course_public_listings (course_id, publication_history_id) VALUES ($1, $2)`,
    [courseId, historyId],
  );
  return { courseId, ownerId, revisionId };
}

async function backendPid(runner: QueryRunner): Promise<number> {
  const rows = await runner.query('SELECT pg_backend_pid() AS pid');
  if (typeof rows[0]?.pid !== 'number') throw new Error('Expected PostgreSQL PID.');
  return rows[0].pid;
}

async function expectFirstStateWriterWaiter(
  observer: DataSource,
  readerPid: number,
  writerFailure: () => unknown,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const failure = writerFailure();
    if (failure !== undefined) throw failure;
    const rows = (await observer.query(
      `SELECT pid, query, wait_event_type AS "waitEventType", pg_blocking_pids(pid) AS "blockingPids"
       FROM pg_stat_activity WHERE datname = current_database() AND pid <> $1`,
      [readerPid],
    )) as readonly LockActivity[];
    if (
      rows.some(
        (row) =>
          row.waitEventType === 'Lock' &&
          row.blockingPids.includes(readerPid) &&
          row.query.replaceAll('"', '').toLowerCase().includes('catalog_courses'),
      )
    )
      return;
    await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  throw new Error('Expected first visibility-state writer to wait on the Course lock.');
}

async function loopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close((error) => {
        if (error !== undefined || address === null || typeof address === 'string')
          rejectPort(error ?? new Error('Expected loopback port.'));
        else resolvePort(address.port);
      });
    });
  });
}
