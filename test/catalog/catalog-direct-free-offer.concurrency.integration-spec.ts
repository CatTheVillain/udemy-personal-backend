import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';

import { DataSource, EntityManager, QueryRunner } from 'typeorm';

import { TypeOrmCatalogLearningSnapshotFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-learning-snapshot.factory';
import {
  TypeOrmCatalogAuthoringRepository,
  TypeOrmCatalogPublicVisibilityRepository,
} from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-catalog-authoring.repository';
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

interface AcceptedInitialFixture {
  readonly courseId: string;
  readonly moderatorId: string;
  readonly ownerId: string;
  readonly revisionId: string;
}

interface AcceptedLaterFixture extends AcceptedInitialFixture {
  readonly publishedRevisionId: string;
}

interface LockActivity {
  readonly blockingPids: readonly number[];
  readonly pid: number;
  readonly query: string;
  readonly waitEventType: string | null;
}

interface WriterTicket<Result> {
  readonly pid: number;
  readonly promise: Promise<Result>;
}

type WriterOperation<Result> = (manager: EntityManager) => Promise<Result>;

describe('Catalog direct free offer Course lock', () => {
  let cleanup: (() => Promise<void>) | undefined;
  let observer: DataSource;
  let plan: IsolatedPostgresPlan;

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
      if (observer?.isInitialized) await observer.destroy();
    } finally {
      await cleanup?.();
    }
  });

  it('holds the same Course lock across current free-offer selection and the production visibility writer', async () => {
    const initial = await prepareAcceptedInitial(observer, plan.schemaName);
    const revisionId = await publishInitialTransaction(observer, initial);
    const fixture: CourseFixture = {
      courseId: initial.courseId,
      ownerId: initial.ownerId,
      revisionId,
    };
    const reader = observer.createQueryRunner();
    const writer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    let writerTask: Promise<string> | undefined;
    let readerReleased = false;

    await reader.connect();
    await reader.startTransaction();
    await writer.initialize();
    try {
      await expect(
        TypeOrmCatalogLearningSnapshotFactory.withManager(reader.manager).directFreeOffer.resolve({
          learnerId: randomUUID(),
          courseId: fixture.courseId,
        }),
      ).resolves.toEqual({
        kind: 'OFFER',
        courseId: fixture.courseId,
        acquiredCourseRevisionId: fixture.revisionId,
      });

      const readerPid = await backendPid(reader);
      const writerTicket = await startWriterTransaction(writer, (manager) =>
        unlistWithProductionWriter(manager, fixture),
      );
      writerTask = writerTicket.promise;
      await expectCourseWaiter(observer, readerPid, writerTicket.pid, writerTask);

      await reader.commitTransaction();
      readerReleased = true;
      await writerTask;

      await expect(
        observer.query(
          `SELECT listing_state FROM "${plan.schemaName}".catalog_course_public_visibility_states WHERE course_id = $1`,
          [fixture.courseId],
        ),
      ).resolves.toEqual([{ listing_state: 'UNLISTED' }]);

      const durableReader = observer.createQueryRunner();
      await durableReader.connect();
      await durableReader.startTransaction();
      try {
        await expect(
          TypeOrmCatalogLearningSnapshotFactory.withManager(
            durableReader.manager,
          ).directFreeOffer.resolve({
            learnerId: randomUUID(),
            courseId: fixture.courseId,
          }),
        ).resolves.toEqual({ kind: 'NO_OFFER' });
      } finally {
        await durableReader.rollbackTransaction();
        await durableReader.release();
      }
    } finally {
      if (!readerReleased && reader.isTransactionActive) await reader.rollbackTransaction();
      await reader.release();
      await writerTask?.catch(() => undefined);
      if (writer.isInitialized) await writer.destroy();
    }
  });

  it('holds the Course lock through unavailable visibility facts until the first visibility-state writer completes', async () => {
    const fixture = await prepareAcceptedInitial(observer, plan.schemaName);
    const reader = observer.createQueryRunner();
    const writer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    let writerTask: Promise<string> | undefined;
    let readerReleased = false;

    await reader.connect();
    await reader.startTransaction();
    await writer.initialize();
    try {
      await expect(
        TypeOrmCatalogLearningSnapshotFactory.withManager(reader.manager).directFreeOffer.resolve({
          learnerId: randomUUID(),
          courseId: fixture.courseId,
        }),
      ).resolves.toEqual({
        kind: 'NO_OFFER',
      });

      const readerPid = await backendPid(reader);
      const writerTicket = await startWriterTransaction(writer, (manager) =>
        publishInitialWithProductionWriter(manager, fixture),
      );
      writerTask = writerTicket.promise;
      await expectCourseWaiter(observer, readerPid, writerTicket.pid, writerTask);

      await reader.commitTransaction();
      readerReleased = true;
      const publishedRevisionId = await writerTask;

      await expect(
        observer.query(
          `SELECT listing_state, restriction_scope, source_kind FROM "${plan.schemaName}".catalog_course_public_visibility_states WHERE course_id = $1`,
          [fixture.courseId],
        ),
      ).resolves.toEqual([
        { listing_state: 'LISTED', restriction_scope: 'NONE', source_kind: 'INITIAL_MARKER' },
      ]);
      await expect(
        observer.query(
          `SELECT current_published_revision_id FROM "${plan.schemaName}".catalog_courses WHERE id = $1`,
          [fixture.courseId],
        ),
      ).resolves.toEqual([{ current_published_revision_id: publishedRevisionId }]);
    } finally {
      if (!readerReleased && reader.isTransactionActive) await reader.rollbackTransaction();
      await reader.release();
      await writerTask?.catch(() => undefined);
      if (writer.isInitialized) await writer.destroy();
    }
  });

  it('holds the Course lock while the production later-publication writer replaces a free revision with a paid revision', async () => {
    const fixture = await prepareAcceptedLater(observer, plan.schemaName);
    const reader = observer.createQueryRunner();
    const writer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    let writerTask: Promise<string> | undefined;
    let readerReleased = false;

    await reader.connect();
    await reader.startTransaction();
    await writer.initialize();
    try {
      await expect(
        TypeOrmCatalogLearningSnapshotFactory.withManager(reader.manager).directFreeOffer.resolve({
          learnerId: randomUUID(),
          courseId: fixture.courseId,
        }),
      ).resolves.toEqual({
        kind: 'OFFER',
        courseId: fixture.courseId,
        acquiredCourseRevisionId: fixture.publishedRevisionId,
      });

      const readerPid = await backendPid(reader);
      const writerTicket = await startWriterTransaction(writer, (manager) =>
        publishLaterWithProductionWriter(manager, fixture),
      );
      writerTask = writerTicket.promise;
      await expectCourseWaiter(observer, readerPid, writerTicket.pid, writerTask);

      await reader.commitTransaction();
      readerReleased = true;
      const paidRevisionId = await writerTask;

      await expect(
        observer.query(
          `SELECT course.current_published_revision_id, revision.price_amount
             FROM "${plan.schemaName}".catalog_courses course
             JOIN "${plan.schemaName}".catalog_course_revisions revision
               ON revision.id = course.current_published_revision_id
            WHERE course.id = $1`,
          [fixture.courseId],
        ),
      ).resolves.toEqual([{ current_published_revision_id: paidRevisionId, price_amount: '100' }]);

      const durableReader = observer.createQueryRunner();
      await durableReader.connect();
      await durableReader.startTransaction();
      try {
        await expect(
          TypeOrmCatalogLearningSnapshotFactory.withManager(
            durableReader.manager,
          ).directFreeOffer.resolve({
            learnerId: randomUUID(),
            courseId: fixture.courseId,
          }),
        ).resolves.toEqual({ kind: 'NO_OFFER' });
      } finally {
        await durableReader.rollbackTransaction();
        await durableReader.release();
      }

      const stalePointerProbe = observer.createQueryRunner();
      await stalePointerProbe.connect();
      await stalePointerProbe.startTransaction();
      try {
        await stalePointerProbe.query(
          `UPDATE "${plan.schemaName}".catalog_courses SET current_published_revision_id = $2 WHERE id = $1`,
          [fixture.courseId, fixture.publishedRevisionId],
        );
        await expect(
          stalePointerProbe.query(
            `SELECT published_revision_id FROM "${plan.schemaName}".catalog_course_publication_history
              WHERE course_id = $1 ORDER BY course_version DESC LIMIT 1`,
            [fixture.courseId],
          ),
        ).resolves.toEqual([{ published_revision_id: paidRevisionId }]);
        await expect(
          TypeOrmCatalogLearningSnapshotFactory.withManager(
            stalePointerProbe.manager,
          ).directFreeOffer.resolve({ learnerId: randomUUID(), courseId: fixture.courseId }),
        ).resolves.toEqual({ kind: 'NO_OFFER' });
      } finally {
        await stalePointerProbe.rollbackTransaction();
        await stalePointerProbe.release();
      }
    } finally {
      if (!readerReleased && reader.isTransactionActive) await reader.rollbackTransaction();
      await reader.release();
      await writerTask?.catch(() => undefined);
      if (writer.isInitialized) await writer.destroy();
    }
  });
});

async function unlistWithProductionWriter(
  manager: EntityManager,
  fixture: CourseFixture,
): Promise<string> {
  const outcome = await new TypeOrmCatalogPublicVisibilityRepository(manager).change({
    actorId: fixture.ownerId,
    courseId: fixture.courseId,
    action: 'UNLIST',
    expectedCourseVersion: 1,
    restrictionReason: null,
    affectedStableLessonIds: [],
  });
  if (outcome.kind !== 'visibility_changed')
    throw new Error('Expected production visibility transition.');
  return outcome.kind;
}

async function prepareAcceptedInitial(
  source: DataSource,
  schema: string,
): Promise<AcceptedInitialFixture> {
  const ownerId = await insertActor(source, schema, 'owner');
  const moderatorId = await insertActor(source, schema, 'moderator');
  const runner = source.createQueryRunner();
  await runner.connect();
  await runner.startTransaction();
  try {
    const repository = new TypeOrmCatalogAuthoringRepository(runner.manager);
    const course = await repository.createInitial({
      actorId: ownerId,
      snapshot: authoredSnapshot(0),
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

async function publishInitialTransaction(
  source: DataSource,
  fixture: AcceptedInitialFixture,
): Promise<string> {
  const runner = source.createQueryRunner();
  await runner.connect();
  await runner.startTransaction();
  try {
    const outcome = await new TypeOrmCatalogAuthoringRepository(runner.manager).publishInitial({
      actorId: fixture.moderatorId,
      courseId: fixture.courseId,
      revisionId: fixture.revisionId,
      expectedCourseVersion: 0,
    });
    if (outcome.kind !== 'published') throw new Error('Expected production initial publication.');
    await runner.commitTransaction();
    return outcome.publication.publishedRevisionId;
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
  }
}

async function publishInitialWithProductionWriter(
  manager: EntityManager,
  fixture: AcceptedInitialFixture,
): Promise<string> {
  const outcome = await new TypeOrmCatalogAuthoringRepository(manager).publishInitial({
    actorId: fixture.moderatorId,
    courseId: fixture.courseId,
    revisionId: fixture.revisionId,
    expectedCourseVersion: 0,
  });
  if (outcome.kind !== 'published') throw new Error('Expected production initial publication.');
  return outcome.publication.publishedRevisionId;
}

async function prepareAcceptedLater(
  source: DataSource,
  schema: string,
): Promise<AcceptedLaterFixture> {
  const initial = await prepareAcceptedInitial(source, schema);
  const publishedRevisionId = await publishInitialTransaction(source, initial);
  const stableLessonRows = await source.query(
    `SELECT stable_lesson_id FROM "${schema}".catalog_course_revision_lessons WHERE course_revision_id = $1`,
    [publishedRevisionId],
  );
  const stableLessonId = stableLessonRows[0]?.stable_lesson_id;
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
        ...authoredSnapshot(100),
        lessons: [{ title: 'Lesson', order: 0, contentProvenanceId: null, stableLessonId }],
      },
    });
    if (requested.kind !== 'requested') throw new Error('Expected later revision request.');
    const submitted = await repository.submitLater({
      actorId: initial.ownerId,
      courseId: initial.courseId,
      revisionId: requested.revision.revisionId,
    });
    if (submitted.kind !== 'submitted') throw new Error('Expected later revision submission.');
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

async function publishLaterWithProductionWriter(
  manager: EntityManager,
  fixture: AcceptedLaterFixture,
): Promise<string> {
  const outcome = await new TypeOrmCatalogAuthoringRepository(manager).publishLater({
    actorId: fixture.moderatorId,
    courseId: fixture.courseId,
    revisionId: fixture.revisionId,
    expectedCourseVersion: 1,
  });
  if (outcome.kind !== 'published') throw new Error('Expected production later publication.');
  return outcome.publication.publishedRevisionId;
}

function authoredSnapshot(priceAmount: number) {
  return {
    title: 'lock fixture',
    description: null,
    priceAmount,
    priceCurrency: 'USD',
    lessons: [{ title: 'Lesson', order: 0, contentProvenanceId: null }],
  };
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

async function backendPid(runner: QueryRunner): Promise<number> {
  const rows = await runner.query('SELECT pg_backend_pid() AS pid');
  if (typeof rows[0]?.pid !== 'number') throw new Error('Expected PostgreSQL PID.');
  return rows[0].pid;
}

async function startWriterTransaction<Result>(
  source: DataSource,
  operation: WriterOperation<Result>,
): Promise<WriterTicket<Result>> {
  const runner = source.createQueryRunner();
  await runner.connect();
  await runner.startTransaction();
  const pid = await backendPid(runner);
  const promise = operation(runner.manager)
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

async function expectCourseWaiter(
  observer: DataSource,
  readerPid: number,
  writerPid: number,
  writerTask: Promise<unknown>,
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
  throw new Error('Expected writer to wait on the direct-free-offer Course lock.');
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
