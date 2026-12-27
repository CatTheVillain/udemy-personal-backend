import { randomBytes, randomInt } from 'node:crypto';

import { DataSource, type EntityManager } from 'typeorm';

import { createIdentityDatabaseOptions } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import {
  type BindingCourse,
  type BindingDatabase,
  type BindingLesson,
  insertBindingCourse,
  newBindingLesson,
} from '../catalog/catalog-media-binding.fixture';
import {
  allocateLoopbackPort,
  backendPid,
  startWriterTransaction,
} from '../fixtures/catalog-publication-lock.fixture';
import { awaitTestLatch, testLatch } from '../learning/learning.fixture';
import {
  type IsolatedPostgresDatabaseOptions,
  type IsolatedPostgresMigrationFactory,
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';

export interface MediaTestDatabase extends BindingDatabase {
  readonly observer: DataSource;
  migrate(): Promise<void>;
}

export interface MediaTestAssociation {
  readonly courseId: string;
  readonly courseRevisionId: string;
  readonly stableLessonId: string;
  readonly contentProvenanceId: string;
}

export type MediaTestKind = 'VIDEO' | 'PDF' | 'TEXT';

export interface MediaAdmittedFixture {
  readonly actorId: string;
  readonly ownerId: string;
  readonly association: MediaTestAssociation;
  readonly contentKind: MediaTestKind;
}

export type MediaBarrierTable =
  'media_immutable_content' | 'media_presentation_pointers' | 'mdi_001_race_control';

export interface MediaWriteBarrier {
  readonly pid: number;
  release(): Promise<void>;
  dispose(): Promise<void>;
}

export interface MediaPointerLock {
  readonly pid: number;
  release(): Promise<void>;
}

/** Holds the concrete pointer selected by the already validated command in a separate backend. */
export async function holdMediaPointer(
  database: MediaTestDatabase,
  association: MediaTestAssociation,
): Promise<MediaPointerLock> {
  const gate = testLatch();
  const holder = await startWriterTransaction(database.observer, async (manager) => {
    const rows: readonly unknown[] = await manager.query(
      `SELECT active_ref FROM ${database.schema}.media_presentation_pointers
       WHERE course_id = $1 AND stable_lesson_id = $2 FOR UPDATE`,
      [association.courseId, association.stableLessonId],
    );
    expect(rows).toHaveLength(1);
    await gate.pause();
  });
  const release = async (): Promise<void> => {
    gate.release();
    await holder.promise;
  };
  try {
    await awaitTestLatch(gate, holder.promise);
  } catch (error: unknown) {
    await release();
    throw error;
  }
  return { pid: holder.pid, release };
}

/** Pauses after the first real write to the contested row, while it is still uncommitted. */
export async function startMediaWriteBarrier(
  database: MediaTestDatabase,
  table: MediaBarrierTable,
  courseId: string,
): Promise<MediaWriteBarrier> {
  if (!/^[0-9a-f-]{36}$/u.test(courseId)) throw new Error('Expected a fixture UUID.');
  const { observer, schema } = database;
  const key = randomInt(1, 2_147_483_647);
  const holder = observer.createQueryRunner();
  let pid: number;
  try {
    await holder.connect();
    pid = await backendPid(holder);
    await holder.startTransaction();
    await holder.query('SELECT pg_advisory_xact_lock($1::bigint)', [key]);
    await observer.query(`CREATE FUNCTION ${schema}.mdi_test_block_media_write() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.course_id::text = TG_ARGV[0] THEN
          PERFORM pg_advisory_xact_lock(TG_ARGV[1]::bigint);
        END IF;
        RETURN NEW;
      END; $$`);
    await observer.query(`CREATE TRIGGER mdi_test_block_media_write AFTER INSERT OR UPDATE ON ${schema}.${table}
      FOR EACH ROW EXECUTE FUNCTION ${schema}.mdi_test_block_media_write('${courseId}', '${key}')`);
    return {
      pid,
      release: async (): Promise<void> => {
        if (holder.isTransactionActive) await holder.commitTransaction();
      },
      dispose: async (): Promise<void> => {
        try {
          await observer.query(`DROP TRIGGER mdi_test_block_media_write ON ${schema}.${table}`);
          await observer.query(`DROP FUNCTION ${schema}.mdi_test_block_media_write()`);
        } finally {
          await holder.release();
        }
      },
    };
  } catch (error: unknown) {
    try {
      if (holder.isTransactionActive) await holder.rollbackTransaction();
    } finally {
      await holder.release();
    }
    throw error;
  }
}

export async function startMediaTestDatabase(preexistingOnly = false): Promise<MediaTestDatabase> {
  const plan = createIsolatedPostgresPlan(
    createIsolatedPostgresEnvironment(
      randomBytes(32).toString('hex'),
      await allocateLoopbackPort(),
    ),
  );
  const options = createIsolatedPostgresDatabaseOptions(plan);
  const application = mediaDataSourceFactory(false);
  const source = application.createDataSource(options);
  const observer = application.createDataSource(options);
  const run = await startIsolatedPostgres(plan);
  const close = async (): Promise<void> => {
    try {
      await Promise.allSettled([
        source.isInitialized ? source.destroy() : Promise.resolve(),
        observer.isInitialized ? observer.destroy() : Promise.resolve(),
      ]).then(assertConnectionsClosed);
    } finally {
      await run.cleanup();
    }
  };

  try {
    await run.migrate(mediaDataSourceFactory(preexistingOnly));
    await source.initialize();
    await observer.initialize();
    await assertDatabaseIdentity(observer, plan.databaseName, plan.schemaName);
    return {
      source,
      observer,
      schema: `"${plan.schemaName}"`,
      close,
      migrate: () => run.migrate(application),
    };
  } catch (error: unknown) {
    await close();
    throw error;
  }
}

export async function makeMediaDraft(
  database: MediaTestDatabase,
  kinds: readonly MediaTestKind[],
): Promise<BindingCourse & { readonly lessons: readonly BindingLesson[] }> {
  const lessons = kinds.map(newBindingLesson);
  const draft = await insertBindingCourse(database, lessons, false);
  return { ...draft, lessons };
}

/** The test-only trusted caller derives the exact admitted tuple from actual Catalog DRAFT facts. */
export async function readAdmittedFixture(
  manager: EntityManager,
  database: MediaTestDatabase,
  draft: BindingCourse,
  lesson: BindingLesson = draft.lesson,
): Promise<MediaAdmittedFixture> {
  const rows: readonly Record<string, unknown>[] = await manager.query(
    `SELECT course.owner_id AS "ownerId", lesson.content_provenance_id AS "provenance",
           lesson.media_source_kind AS "kind"
     FROM ${database.schema}.catalog_courses course
     JOIN ${database.schema}.catalog_course_revisions revision ON revision.course_id = course.id
     JOIN ${database.schema}.catalog_course_revision_lessons lesson ON lesson.course_revision_id = revision.id
     WHERE course.id = $1 AND course.owner_id = $2 AND revision.lifecycle = 'DRAFT'
       AND revision.id = $3 AND lesson.stable_lesson_id = $4`,
    [draft.courseId, draft.ownerId, draft.catalogSnapshotId, lesson.stableLessonId],
  );
  const row = rows[0];
  if (
    rows.length !== 1 ||
    row === undefined ||
    typeof row.ownerId !== 'string' ||
    typeof row.provenance !== 'string' ||
    (row.kind !== 'VIDEO' && row.kind !== 'PDF' && row.kind !== 'TEXT')
  ) {
    throw new Error('Expected one exact owned DRAFT media fixture.');
  }
  return {
    actorId: row.ownerId,
    ownerId: row.ownerId,
    association: {
      courseId: draft.courseId,
      courseRevisionId: draft.catalogSnapshotId,
      stableLessonId: lesson.stableLessonId,
      contentProvenanceId: row.provenance,
    },
    contentKind: row.kind,
  };
}

function mediaDataSourceFactory(preexistingOnly: boolean): IsolatedPostgresMigrationFactory {
  return {
    createDataSource(options: IsolatedPostgresDatabaseOptions): DataSource {
      const configuration = createIdentityDatabaseOptions(options);
      if (!preexistingOnly) return new DataSource(configuration);
      if (!Array.isArray(configuration.migrations)) {
        throw new Error('Expected the ordered application migrations.');
      }
      const cutoff = configuration.migrations.findIndex(
        (migration) => typeof migration === 'function' && migration.name.endsWith('1762387200000'),
      );
      if (cutoff < 0) throw new Error('Expected the pre-MDI-001 Learning migration.');
      return new DataSource({
        ...configuration,
        migrations: configuration.migrations.slice(0, cutoff + 1),
      });
    },
  };
}

function assertConnectionsClosed(results: readonly PromiseSettledResult<void>[]): void {
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
}

async function assertDatabaseIdentity(
  observer: DataSource,
  database: string,
  schema: string,
): Promise<void> {
  const identity: unknown = await observer.query(
    `SELECT current_database() AS database, to_regnamespace($1)::text AS schema,
            current_setting('server_version') AS version`,
    [schema],
  );
  expect(identity).toEqual([{ database, schema, version: expect.stringMatching(/^18\.4\b/u) }]);
}
