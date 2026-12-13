import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

import { DataSource, EntityManager } from 'typeorm';

import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import type { MediaContentKind } from '../../src/modules/media/application/contracts/media-source.contracts';
import type {
  MediaCatalogBindingBatchRequest,
  MediaCatalogBindingBatchResult,
  MediaCatalogBindingConstructResult,
} from '../../src/modules/media/application/contracts/media-catalog-binding.contracts';
import {
  type MediaLockedRevisionInput,
  TypeOrmMediaCatalogBindingFactory,
} from '../../src/modules/media/infrastructure/persistence/typeorm-media-catalog-binding.factory';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  type IsolatedPostgresRun,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';

export interface BindingDatabase {
  readonly source: DataSource;
  readonly schema: string;
  close(): Promise<void>;
}

export interface BindingCourse {
  readonly courseId: string;
  readonly ownerId: string;
  readonly catalogSnapshotId: string;
  readonly lesson: BindingLesson;
}

export interface BindingLesson {
  readonly stableLessonId: string;
  readonly contentProvenanceId: string | null;
  readonly contentKind: MediaContentKind | null;
  readonly contentRef: string;
  readonly associationId: string;
  readonly lessonContentVersion: number;
}

export interface BindingEffects {
  readonly bindings: unknown;
  readonly seals: unknown;
  readonly caller: unknown;
  readonly foreign: unknown;
}

interface LockWait {
  readonly query: string;
  readonly blockers: readonly number[];
}

interface MediaTrace {
  readonly factory: jest.SpyInstance<
    MediaCatalogBindingConstructResult,
    [MediaLockedRevisionInput]
  >;
  readonly requests: MediaCatalogBindingBatchRequest[];
  readonly observations: MediaCatalogBindingBatchResult[];
}

export function newBindingLesson(contentKind: MediaContentKind | null): BindingLesson {
  return {
    stableLessonId: randomUUID(),
    contentProvenanceId: contentKind === null ? null : `case:Ω:${randomUUID()} `,
    contentRef: `opaque:Ω:${randomUUID()} `,
    contentKind,
    associationId: randomUUID(),
    lessonContentVersion: 0,
  };
}

export async function startBindingDatabase(): Promise<BindingDatabase> {
  const plan = createIsolatedPostgresPlan(
    createIsolatedPostgresEnvironment(randomBytes(32).toString('hex'), await loopbackPort()),
  );
  const run = await startIsolatedPostgres(plan);
  const source = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
  try {
    await run.migrate({ createDataSource: createIdentityDataSource });
    await source.initialize();
    const schema = `"${plan.schemaName}"`;
    await source.query(`CREATE TABLE ${schema}.cmb_test_caller_effects (id uuid PRIMARY KEY)`);
    return { source, schema, close: (): Promise<void> => closeDatabase(source, run) };
  } catch (error) {
    await closeDatabase(source, run);
    throw error;
  }
}

// The normal Catalog submit rejects declared PENDING Media. Tests intentionally assemble
// a constraint-valid ACCEPTED snapshot and exact PENDING association without that transition.
export async function insertBindingCourse(
  database: BindingDatabase,
  lessons: readonly BindingLesson[],
  published = true,
): Promise<BindingCourse> {
  const { schema, source } = database;
  const courseId = randomUUID();
  const ownerId = randomUUID();
  const catalogSnapshotId = randomUUID();
  await source.transaction(async (manager) => {
    await manager.query(
      `INSERT INTO ${schema}.identity_users (id, normalized_email, password_hash, created_at, updated_at)
       VALUES ($1, $2, 'test-hash', clock_timestamp(), clock_timestamp())`,
      [ownerId, `cmb-${ownerId}@example.test`],
    );
    await manager.query(
      `INSERT INTO ${schema}.catalog_courses (id, owner_id, course_version) VALUES ($1, $2, 0)`,
      [courseId, ownerId],
    );
    await manager.query(
      `INSERT INTO ${schema}.catalog_course_revisions
       (id, course_id, revision_number, initial_generation, kind, lifecycle, title, price_amount, price_currency)
       VALUES ($1, $2, 1, 1, 'INITIAL', 'DRAFT', 'CMB fixture', 0, 'USD')`,
      [catalogSnapshotId, courseId],
    );
    for (const [index, lesson] of lessons.entries()) {
      await manager.query(
        `INSERT INTO ${schema}.catalog_course_revision_lessons
         (course_revision_id, stable_lesson_id, title, lesson_order, content_provenance_id, media_source_kind)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          catalogSnapshotId,
          lesson.stableLessonId,
          `Lesson ${index}`,
          index,
          lesson.contentProvenanceId,
          lesson.contentKind,
        ],
      );
    }
    if (published) {
      await manager.query(
        `UPDATE ${schema}.catalog_course_revisions SET lifecycle = 'ACCEPTED' WHERE id = $1`,
        [catalogSnapshotId],
      );
      await manager.query(
        `UPDATE ${schema}.catalog_courses SET current_published_revision_id = $2, course_version = 1 WHERE id = $1`,
        [courseId, catalogSnapshotId],
      );
      await manager.query(
        `INSERT INTO ${schema}.catalog_course_publication_history
         (id, course_id, published_revision_id, published_by_id, course_version, transition_kind)
         VALUES ($1, $2, $3, $4, 1, 'FIRST_PUBLICATION')`,
        [randomUUID(), courseId, catalogSnapshotId, ownerId],
      );
    }
  });
  return { courseId, ownerId, catalogSnapshotId, lesson: lessons[0] ?? newBindingLesson(null) };
}

export async function insertMediaAssociation(
  database: BindingDatabase,
  target: BindingCourse,
  lesson: BindingLesson,
  manager: EntityManager = database.source.manager,
): Promise<void> {
  const { schema } = database;
  const text = { blocks: [{ kind: 'paragraph', children: [{ kind: 'text', value: 'Lesson' }] }] };
  await manager.query(
    `INSERT INTO ${schema}.media_source_associations
     (id, course_id, course_revision_id, stable_lesson_id, content_provenance_id,
      content_kind, content_ref, binding_version, text_document)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      lesson.associationId,
      target.courseId,
      target.catalogSnapshotId,
      lesson.stableLessonId,
      lesson.contentProvenanceId,
      lesson.contentKind,
      lesson.contentRef,
      lesson.lessonContentVersion,
      lesson.contentKind === 'TEXT' ? text : null,
    ],
  );
  if (lesson.contentKind !== 'TEXT') {
    await manager.query(
      `INSERT INTO ${schema}.media_file_operations
       (id, association_id, content_kind, locator, generation_id, object_key_suffix, storage_marker,
        expected_sha256, expected_byte_length, state)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, 'PENDING')`,
      [
        randomUUID(),
        lesson.associationId,
        lesson.contentKind,
        randomUUID(),
        randomUUID(),
        randomBytes(16).toString('hex'),
        randomBytes(16).toString('hex'),
        'a'.repeat(64),
      ],
    );
  }
}

/** Test-only durable readiness change with the actual ingest schema constraints enabled. */
export async function promoteFile(database: BindingDatabase, lesson: BindingLesson): Promise<void> {
  await database.source.query(
    `UPDATE ${database.schema}.media_file_operations SET
       state = 'READY', verified_at = clock_timestamp(), admission_count = 1, put_count = 1,
       head_count = 1, receipt_kind = content_kind, receipt_byte_length = expected_byte_length,
       receipt_sha256 = expected_sha256, receipt_marker = storage_marker,
       receipt_accepted_at = clock_timestamp(), fence = $2, effect_admission_token = $3,
       effect_token = $4, effect_action = 'HEAD', get_authorized = true
     WHERE association_id = $1`,
    [lesson.associationId, randomUUID(), randomUUID(), randomUUID()],
  );
}

export async function insertLaterPublication(
  database: BindingDatabase,
  target: BindingCourse,
): Promise<BindingCourse> {
  const { schema, source } = database;
  const { courseId, ownerId, catalogSnapshotId: previousId } = target;
  const catalogSnapshotId = randomUUID();
  const lesson = {
    ...target.lesson,
    lessonContentVersion: 1,
    associationId: randomUUID(),
    contentRef: `later:${randomUUID()}`,
  };
  await source.transaction(async (manager) => {
    await manager.query(
      `INSERT INTO ${schema}.catalog_course_revisions
        (id, course_id, revision_number, kind, lifecycle, source_revision_id, base_course_version,
         minor_lineage_root_revision_id, title, price_amount, price_currency)
       VALUES ($1, $2, 2, 'MINOR', 'DRAFT', $3, 1, $3, 'Later CMB fixture', 0, 'USD')`,
      [catalogSnapshotId, courseId, previousId],
    );
    await manager.query(
      `INSERT INTO ${schema}.catalog_course_revision_lessons
        (course_revision_id, stable_lesson_id, title, lesson_order, content_provenance_id, media_source_kind)
       VALUES ($1, $2, 'Lesson 0', 0, $3, $4)`,
      [catalogSnapshotId, lesson.stableLessonId, lesson.contentProvenanceId, lesson.contentKind],
    );
    await manager.query(
      `UPDATE ${schema}.catalog_course_revisions SET lifecycle = 'ACCEPTED' WHERE id = $1`,
      [catalogSnapshotId],
    );
    await manager.query(
      `UPDATE ${schema}.catalog_courses SET current_published_revision_id = $2, course_version = 2 WHERE id = $1`,
      [courseId, catalogSnapshotId],
    );
    await manager.query(
      `INSERT INTO ${schema}.catalog_course_publication_history
        (id, course_id, published_revision_id, previous_published_revision_id, published_by_id, course_version, transition_kind)
       VALUES ($1, $2, $3, $4, $5, 2, 'LATER_PUBLICATION')`,
      [randomUUID(), courseId, catalogSnapshotId, previousId, ownerId],
    );
  });
  return { courseId, ownerId, catalogSnapshotId, lesson };
}

export async function readEffects(
  database: BindingDatabase,
  catalogSnapshotId: string,
  sentinel: string,
): Promise<BindingEffects> {
  const { schema, source } = database;
  const bindings: unknown = await source.query(
    `SELECT stable_lesson_id, content_ref, lesson_content_version::text, content_kind
     FROM ${schema}.catalog_media_bindings WHERE catalog_snapshot_id = $1 ORDER BY stable_lesson_id`,
    [catalogSnapshotId],
  );
  const seals: unknown = await source.query(
    `SELECT membership_count, binding_count, absence_count FROM ${schema}.catalog_media_binding_seals WHERE catalog_snapshot_id = $1`,
    [catalogSnapshotId],
  );
  const caller: unknown = await source.query(
    `SELECT id FROM ${schema}.cmb_test_caller_effects WHERE id = $1`,
    [sentinel],
  );
  const foreign: unknown = await source.query(
    `SELECT
      (SELECT count(*)::int FROM ${schema}.commerce_orders) AS orders,
      (SELECT count(*)::int FROM ${schema}.commerce_order_items) AS order_items,
      (SELECT count(*)::int FROM ${schema}.learning_direct_free_acquisition_requests) AS direct_free_acquisition_requests,
      (SELECT count(*)::int FROM information_schema.tables WHERE table_schema = $1
         AND table_name ~ '(enrollment|acquisition)'
         AND table_name NOT IN ('learning_enrollments', 'learning_direct_free_acquisition_requests')
      ) AS unexpected_acquisition_or_enrollment_tables`,
    [schema.slice(1, -1)],
  );
  return { bindings, seals, caller, foreign };
}

export async function readEnrollmentRows(database: BindingDatabase): Promise<readonly unknown[]> {
  return database.source.query(
    `SELECT * FROM ${database.schema}.learning_enrollments ORDER BY enrollment_id`,
  );
}

export function traceMedia(): MediaTrace {
  const requests: MediaCatalogBindingBatchRequest[] = [];
  const observations: MediaCatalogBindingBatchResult[] = [];
  const realFactory = TypeOrmMediaCatalogBindingFactory.createForLockedRevision;
  const factory = jest
    .spyOn(TypeOrmMediaCatalogBindingFactory, 'createForLockedRevision')
    .mockImplementation((input) => {
      const created = realFactory(input);
      if (created.kind === 'CONSTRUCTED') {
        const resolveBatch = created.bridge.resolveBatch.bind(created.bridge);
        jest.spyOn(created.bridge, 'resolveBatch').mockImplementation(async (request) => {
          requests.push(request);
          const result = await resolveBatch(request);
          observations.push(result);
          return result;
        });
      }
      return created;
    });
  return { factory, requests, observations };
}

export async function waitForCourseBlock(
  database: BindingDatabase,
  loserPid: number,
  winnerPid: number,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const rows: readonly LockWait[] = await database.source.query(
      `SELECT query, pg_blocking_pids(pid) AS blockers
       FROM pg_stat_activity WHERE pid = $1 AND datname = current_database() AND wait_event_type = 'Lock'`,
      [loserPid],
    );
    const blocked = rows[0];
    if (blocked?.blockers.includes(winnerPid)) {
      expect(blocked.query.replaceAll('"', '').toLowerCase()).toMatch(/\bcatalog_courses\b/u);
      return;
    }
    await delay(20);
  }
  throw new Error('PostgreSQL did not observe the second seal waiting on the first connection.');
}

async function closeDatabase(source: DataSource, run: IsolatedPostgresRun): Promise<void> {
  try {
    if (source.isInitialized) await source.destroy();
  } finally {
    await run.cleanup();
  }
}

async function loopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close((error) => {
        if (error !== undefined || address === null || typeof address === 'string')
          rejectPort(error ?? new Error('Expected isolated loopback port.'));
        else resolvePort(address.port);
      });
    });
  });
}
