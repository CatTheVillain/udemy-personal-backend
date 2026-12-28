import { randomUUID } from 'node:crypto';

import { TypeOrmCatalogMediaBindingFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-media-binding.factory';
import { TypeOrmMediaCatalogBindingFactory } from '../../src/modules/media/infrastructure/persistence/typeorm-media-catalog-binding.factory';
import {
  type BindingCourse,
  type BindingLesson,
  insertBindingCourse,
  insertMediaAssociation,
  newBindingLesson,
  promoteFile,
} from '../catalog/catalog-media-binding.fixture';
import { type MediaTestDatabase, startMediaTestDatabase } from './mdi-001.fixture';

interface LegacyFixture {
  readonly published: BindingCourse;
  readonly pending: BindingCourse;
  readonly readyFile: BindingLesson;
  readonly readyText: BindingLesson;
  readonly enrollmentId: string;
}

describe('MDI1-AC-05 forward migration and existing Media/CMB compatibility', () => {
  let database: MediaTestDatabase;

  beforeAll(async () => {
    database = await startMediaTestDatabase(true);
  });

  afterAll(async () => {
    await database?.close();
  });

  it('adds a Media migration after the existing data and preserves exact old bindings/readiness', async () => {
    const fixture = await seedLegacy(database);
    const before = await legacyRows(database, fixture);
    const migrationsBefore = await migrationNames(database);
    expect(migrationsBefore.at(-1)?.name).toMatch(/1762387200000$/u);
    await expectLegacyBehavior(database, fixture);

    await database.migrate();

    const migrationsAfter = await migrationNames(database);
    expect(migrationsAfter.slice(0, migrationsBefore.length)).toEqual(migrationsBefore);
    expect(migrationsAfter.slice(migrationsBefore.length)).toEqual([
      { name: 'AddMediaImmutableContent1762473600000' },
      { name: 'AddMediaFileEffects1762560000000' },
    ]);
    expect(await legacyRows(database, fixture)).toEqual(before);
    await expectLegacyBehavior(database, fixture);

    const c3State: unknown = await database.observer.query(
      `SELECT count(*)::integer AS total FROM ${database.schema}.media_immutable_content`,
    );
    expect(c3State).toEqual([{ total: 0 }]);
  });
});

async function seedLegacy(database: MediaTestDatabase): Promise<LegacyFixture> {
  const readyText = newBindingLesson('TEXT');
  const readyFile = newBindingLesson('VIDEO');
  const pendingFile = newBindingLesson('PDF');
  const published = await insertBindingCourse(database, [readyFile, readyText]);
  const pending = await insertBindingCourse(database, [pendingFile], false);
  await insertMediaAssociation(database, published, readyFile);
  await insertMediaAssociation(database, published, readyText);
  await insertMediaAssociation(database, pending, pendingFile);
  await promoteFile(database, readyFile);
  const enrollmentId = randomUUID();
  await database.source.query(
    `INSERT INTO ${database.schema}.learning_enrollments
       (enrollment_id, acquisition_id, learner_id, course_id, acquired_course_revision_id,
        captured_order_id, captured_attempt_reservation_id, captured_at, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp(), 'ACTIVE')`,
    [
      enrollmentId,
      randomUUID(),
      published.ownerId,
      published.courseId,
      published.catalogSnapshotId,
      randomUUID(),
      randomUUID(),
    ],
  );
  await expect(
    database.source.transaction((manager) =>
      TypeOrmCatalogMediaBindingFactory.withManager(manager).sealService.sealForAcquisition({
        catalogSnapshotId: published.catalogSnapshotId,
      }),
    ),
  ).resolves.toMatchObject({ kind: 'SEALED', membershipCount: 2, bindingCount: 2 });
  return { published, pending, readyFile, readyText, enrollmentId };
}

async function expectLegacyBehavior(
  database: MediaTestDatabase,
  fixture: LegacyFixture,
): Promise<void> {
  await database.observer.transaction(async (manager) => {
    const { readPort } = await TypeOrmCatalogMediaBindingFactory.createMediaReadExport({ manager });
    for (const lesson of [fixture.readyFile, fixture.readyText]) {
      await expect(
        readPort.resolve({
          catalogSnapshotId: fixture.published.catalogSnapshotId,
          stableLessonId: lesson.stableLessonId,
          expectedLessonContentVersion: lesson.lessonContentVersion,
        }),
      ).resolves.toEqual({
        kind: 'FOUND',
        contentRef: lesson.contentRef,
        lessonContentVersion: lesson.lessonContentVersion,
        contentKind: lesson.contentKind,
      });
    }
    const pending = fixture.pending.lesson;
    const construction = TypeOrmMediaCatalogBindingFactory.createForLockedRevision({
      manager,
      courseRevisionId: fixture.pending.catalogSnapshotId,
    });
    if (construction.kind !== 'CONSTRUCTED') throw new Error('Expected the real Media bridge.');
    const entry = {
      stableLessonId: pending.stableLessonId,
      contentProvenanceId: pending.contentProvenanceId,
    };
    await expect(construction.bridge.resolveBatch({ entries: [entry] })).resolves.toEqual({
      kind: 'RESOLVED',
      observations: [{ kind: 'NOT_READY', ...entry }],
    });
  });
}

function migrationNames(database: MediaTestDatabase): Promise<readonly { name: string }[]> {
  return database.observer.query(`SELECT name FROM ${database.schema}.migrations ORDER BY id`);
}

async function legacyRows(database: MediaTestDatabase, fixture: LegacyFixture): Promise<unknown> {
  const { observer, schema } = database;
  const revisions = [fixture.published.catalogSnapshotId, fixture.pending.catalogSnapshotId];
  const associations = [
    fixture.readyFile.associationId,
    fixture.readyText.associationId,
    fixture.pending.lesson.associationId,
  ];
  return Promise.all([
    observer.query(
      `SELECT to_jsonb(row_data) AS value FROM ${schema}.media_source_associations row_data
       WHERE id = ANY($1::uuid[]) ORDER BY id`,
      [associations],
    ),
    observer.query(
      `SELECT to_jsonb(row_data) AS value FROM ${schema}.media_file_operations row_data
       WHERE association_id = ANY($1::uuid[]) ORDER BY id`,
      [associations],
    ),
    observer.query(
      `SELECT to_jsonb(row_data) AS value FROM ${schema}.catalog_media_bindings row_data
       WHERE catalog_snapshot_id = ANY($1::uuid[]) ORDER BY catalog_snapshot_id, stable_lesson_id`,
      [revisions],
    ),
    observer.query(
      `SELECT to_jsonb(row_data) AS value FROM ${schema}.catalog_media_binding_seals row_data
       WHERE catalog_snapshot_id = ANY($1::uuid[]) ORDER BY catalog_snapshot_id`,
      [revisions],
    ),
    observer.query(
      `SELECT to_jsonb(row_data) AS value FROM ${schema}.learning_enrollments row_data
       WHERE enrollment_id = $1`,
      [fixture.enrollmentId],
    ),
  ]);
}
