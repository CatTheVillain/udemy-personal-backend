import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';

import { DataSource, EntityManager, QueryRunner } from 'typeorm';

import { TypeOrmCatalogAuthoringRepository } from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-catalog-authoring.repository';

export interface AcceptedCatalogInitialFixture {
  readonly courseId: string;
  readonly moderatorId: string;
  readonly ownerId: string;
  readonly revisionId: string;
}

export interface AcceptedCatalogLaterFixture extends AcceptedCatalogInitialFixture {
  readonly publishedRevisionId: string;
}

interface LockActivity {
  readonly blockingPids: readonly number[];
  readonly pid: number;
  readonly query: string;
  readonly waitEventType: string | null;
}

export interface WriterTicket<Result> {
  readonly pid: number;
  readonly promise: Promise<Result>;
}

export type WriterOperation<Result> = (manager: EntityManager) => Promise<Result>;

export async function prepareAcceptedCatalogInitial(
  source: DataSource,
  schema: string,
  priceAmount: number,
  contentProvenanceId: string | null = null,
): Promise<AcceptedCatalogInitialFixture> {
  const ownerId = await insertActor(source, schema, 'owner');
  const moderatorId = await insertActor(source, schema, 'moderator');
  const runner = source.createQueryRunner();
  await runner.connect();
  await runner.startTransaction();
  try {
    const repository = new TypeOrmCatalogAuthoringRepository(runner.manager);
    const course = await repository.createInitial({
      actorId: ownerId,
      snapshot: {
        title: 'Catalog lock fixture',
        description: null,
        priceAmount,
        priceCurrency: 'USD',
        lessons: [{ title: 'Lesson', order: 0, contentProvenanceId }],
      },
    });
    if (course.currentInitialCandidateId === null) throw new Error('Expected initial candidate.');
    const submitted = await repository.submitInitial({
      actorId: ownerId,
      courseId: course.courseId,
      revisionId: course.currentInitialCandidateId,
    });
    if (submitted.kind !== 'submitted') throw new Error('Expected initial submission.');
    const reviewed = await repository.reviewInitial({
      actorId: moderatorId,
      courseId: course.courseId,
      revisionId: course.currentInitialCandidateId,
      decision: 'ACCEPT',
      resolvedClassification: null,
      reason: null,
    });
    if (reviewed.kind !== 'reviewed') throw new Error('Expected accepted initial revision.');
    await runner.commitTransaction();
    return {
      courseId: course.courseId,
      moderatorId,
      ownerId,
      revisionId: course.currentInitialCandidateId,
    };
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
  }
}

export async function publishCatalogInitial(
  source: DataSource,
  fixture: AcceptedCatalogInitialFixture,
): Promise<string> {
  const runner = source.createQueryRunner();
  await runner.connect();
  await runner.startTransaction();
  try {
    const publishedRevisionId = await publishCatalogInitialWithManager(runner.manager, fixture);
    await runner.commitTransaction();
    return publishedRevisionId;
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
  }
}

export async function publishCatalogInitialWithManager(
  manager: EntityManager,
  fixture: AcceptedCatalogInitialFixture,
): Promise<string> {
  const outcome = await new TypeOrmCatalogAuthoringRepository(manager).publishInitial({
    actorId: fixture.moderatorId,
    courseId: fixture.courseId,
    revisionId: fixture.revisionId,
    expectedCourseVersion: 0,
  });
  if (outcome.kind !== 'published') throw new Error('Expected initial publication.');
  return outcome.publication.publishedRevisionId;
}

export async function prepareAcceptedCatalogLater(
  source: DataSource,
  schema: string,
  priceAmount: number,
  initialContentProvenanceId: string | null = null,
): Promise<AcceptedCatalogLaterFixture> {
  const initial = await prepareAcceptedCatalogInitial(
    source,
    schema,
    0,
    initialContentProvenanceId,
  );
  const publishedRevisionId = await publishCatalogInitial(source, initial);
  const lessonRows = await source.query(
    `SELECT stable_lesson_id FROM "${schema}".catalog_course_revision_lessons WHERE course_revision_id = $1`,
    [publishedRevisionId],
  );
  const stableLessonId = lessonRows[0]?.stable_lesson_id;
  if (typeof stableLessonId !== 'string') throw new Error('Expected published stable lesson.');

  const runner = source.createQueryRunner();
  await runner.connect();
  await runner.startTransaction();
  try {
    const repository = new TypeOrmCatalogAuthoringRepository(runner.manager);
    const requested = await repository.requestLater({
      actorId: initial.ownerId,
      courseId: initial.courseId,
      basePublishedRevisionId: publishedRevisionId,
      snapshot: {
        title: 'Catalog later lock fixture',
        description: null,
        priceAmount,
        priceCurrency: 'USD',
        lessons: [{ title: 'Lesson', order: 0, contentProvenanceId: null, stableLessonId }],
      },
    });
    if (requested.kind !== 'requested') throw new Error('Expected later request.');
    const submitted = await repository.submitLater({
      actorId: initial.ownerId,
      courseId: initial.courseId,
      revisionId: requested.revision.revisionId,
    });
    if (submitted.kind !== 'submitted') throw new Error('Expected later submission.');
    const reviewed = await repository.reviewLater({
      actorId: initial.moderatorId,
      courseId: initial.courseId,
      revisionId: requested.revision.revisionId,
      decision: 'ACCEPT',
      resolvedClassification: 'MINOR',
      reason: null,
    });
    if (reviewed.kind !== 'reviewed') throw new Error('Expected accepted later revision.');
    await runner.commitTransaction();
    return { ...initial, publishedRevisionId, revisionId: requested.revision.revisionId };
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
  }
}

export async function publishCatalogLaterWithManager(
  manager: EntityManager,
  fixture: AcceptedCatalogLaterFixture,
): Promise<string> {
  const outcome = await new TypeOrmCatalogAuthoringRepository(manager).publishLater({
    actorId: fixture.moderatorId,
    courseId: fixture.courseId,
    revisionId: fixture.revisionId,
    expectedCourseVersion: 1,
  });
  if (outcome.kind !== 'published') throw new Error('Expected later publication.');
  return outcome.publication.publishedRevisionId;
}

export async function startWriterTransaction<Result>(
  source: DataSource,
  operation: WriterOperation<Result>,
): Promise<WriterTicket<Result>> {
  const runner = source.createQueryRunner();
  let pid: number;
  try {
    await runner.connect();
    await runner.startTransaction();
    pid = await backendPid(runner);
  } catch (error: unknown) {
    try {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
    } finally {
      await runner.release();
    }
    throw error;
  }
  const promise = Promise.resolve()
    .then(() => operation(runner.manager))
    .then(async (result) => {
      await runner.commitTransaction();
      return result;
    })
    .catch(async (error: unknown) => {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      throw error;
    })
    .finally(async () => {
      await runner.release();
    });
  return { pid, promise };
}

export async function expectCourseLockWaiter(
  observer: DataSource,
  readerPid: number,
  writerPid: number,
  writerTask: Promise<unknown>,
  operationName: string,
): Promise<void> {
  let writerError: unknown;
  void writerTask.catch((error: unknown) => {
    writerError = error;
  });
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (writerError !== undefined) throw writerError;
    const rows = (await observer.query(
      `SELECT pid, query, wait_event_type AS "waitEventType", pg_blocking_pids(pid) AS "blockingPids"
       FROM pg_stat_activity WHERE datname = current_database() AND pid = $1`,
      [writerPid],
    )) as readonly LockActivity[];
    if (
      writerPid !== readerPid &&
      rows.some(
        (row) =>
          row.pid === writerPid &&
          row.waitEventType === 'Lock' &&
          row.blockingPids.includes(readerPid) &&
          /catalog_courses[\s\S]*for update/i.test(row.query.replaceAll('"', '')),
      )
    )
      return;
    await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  throw new Error(`Expected ${operationName} writer to wait on the Course lock.`);
}

export async function backendPid(runner: QueryRunner): Promise<number> {
  const rows = await runner.query('SELECT pg_backend_pid() AS pid');
  if (typeof rows[0]?.pid !== 'number') throw new Error('Expected PostgreSQL PID.');
  return rows[0].pid;
}

export async function allocateLoopbackPort(): Promise<number> {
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

async function insertActor(source: DataSource, schema: string, label: string): Promise<string> {
  const id = randomUUID();
  await source.query(
    `INSERT INTO "${schema}".identity_users (id, normalized_email, password_hash, created_at, updated_at)
     VALUES ($1, $2, 'test-hash', clock_timestamp(), clock_timestamp())`,
    [id, `${label}-${id}@example.test`],
  );
  return id;
}
