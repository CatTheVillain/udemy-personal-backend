import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import type { INestApplication } from '@nestjs/common';
import { Test as NestTest } from '@nestjs/testing';
import type { DestinationStream } from 'pino';
import { DataSource, type EntityManager } from 'typeorm';

import { AppModule } from '../../src/app.module';
import { ApplicationOptions, configureApplication } from '../../src/main';
import { TypeOrmCatalogMediaBindingFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-media-binding.factory';
import { LearningCapturedAcquisitionScopeFactory } from '../../src/modules/learning/infrastructure/persistence/learning-captured-acquisition-scope.factory';
import type { MediaFileEffectStage } from '../../src/modules/media/application/contracts/media-file-effects.contracts';
import type {
  MediaFileGenerationRef,
  MediaImmutableContentRef,
  MediaLessonAssociation,
} from '../../src/modules/media/application/contracts/media-immutable-content.contracts';
import {
  MEDIA_PROTECTED_FILE_READER_PORT,
  type MediaProtectedFileDescriptor,
  type MediaProtectedFileReaderPort,
} from '../../src/modules/media/application/interfaces/media-protected-file-reader.port';
import type { MediaSourceIngressPort } from '../../src/modules/media/application/interfaces/media-source-ingress.port';
import { TypeOrmMediaFileFinalizationComposer } from '../../src/modules/media/infrastructure/composition/typeorm-media-file-finalization-composer';
import { TypeOrmMediaImmutableContentFactory } from '../../src/modules/media/infrastructure/persistence/typeorm-media-immutable-content.factory';
import {
  insertBindingCourse,
  insertMediaAssociation,
  newBindingLesson,
  promoteFile,
  type BindingCourse,
} from '../catalog/catalog-media-binding.fixture';
import type { Mdi003FixtureFile } from '../media/mdi-003.fixture';
import { completePreparation } from './learning-media-access-p7.fixture';
import {
  captureFor,
  databaseSchema,
  LEARNING_ORIGIN,
  type FixtureCourse,
  type LearningDatabase,
} from './learning.fixture';

export interface Mdi006ProtectedFile {
  readonly course: FixtureCourse;
  readonly path: string;
  readonly enrollmentTarget: string;
  readonly lessonId: string;
  readonly reference: MediaFileGenerationRef;
  readonly descriptor: MediaProtectedFileDescriptor;
  readonly writeOperationKey: string;
}

interface Mdi006Successor {
  readonly course: FixtureCourse;
  readonly descriptor: MediaProtectedFileDescriptor;
  readonly reference: MediaFileGenerationRef;
  selectMinor(): Promise<void>;
}

interface CommittedFileEvidence {
  readonly receiptId: string;
  readonly objectIdentity: string;
  readonly digest: string;
  readonly length: number;
  readonly writeOperationKey: string;
}

type ComposeReader = (source: DataSource) => MediaProtectedFileReaderPort;

/** The only application override on this profile selects the private reader. */
export async function mountMdi006Application(
  database: LearningDatabase,
  composeReader?: ComposeReader,
  logDestination?: DestinationStream,
): Promise<INestApplication> {
  const options = database.source.options;
  if (
    options.type !== 'postgres' ||
    options.host !== '127.0.0.1' ||
    typeof options.password !== 'string' ||
    databaseSchema(database.source) !== database.schema
  ) {
    throw new Error('MDI-006 requires the disposable loopback PostgreSQL fixture.');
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
  const builder = NestTest.createTestingModule({ imports: [AppModule] });
  if (composeReader !== undefined) {
    builder.overrideProvider(MEDIA_PROTECTED_FILE_READER_PORT).useFactory({
      factory: composeReader,
      inject: [DataSource],
    });
  }
  const module = await builder.compile();
  const app = module.createNestApplication({ logger: false });
  try {
    configureApplication(app, new ApplicationOptions(undefined, logDestination));
    await app.init();
    return app;
  } catch (error: unknown) {
    await app.close();
    throw error;
  }
}

export function mdi006ContentPath(enrollmentTarget: string, stableLessonId: string): string {
  return `/api/v1/learning/enrollments/${enrollmentTarget}/lessons/${stableLessonId}/content`;
}

/** Seeds real committed MDI-003 bytes and a separately identified test-local Catalog binding. */
export async function seedMdi006ProtectedFile(
  database: LearningDatabase,
  learnerId: string,
  fixture: Mdi003FixtureFile,
): Promise<Mdi006ProtectedFile> {
  const lesson = newBindingLesson(fixture.kind);
  const draft = await insertBindingCourse(database, [lesson], false);
  const { reference, descriptor, writeOperationKey } = await finalizeFile(database, draft, fixture);
  const course = initialCourse(draft);
  const enrollmentTarget = await database.source.transaction(async (manager) => {
    await alignLocalPublication(manager, database.schema, course);
    await alignLocalSeal(manager, database.schema, draft, reference);
    return enroll(manager, course, learnerId);
  });
  return {
    course,
    enrollmentTarget,
    path: mdi006ContentPath(enrollmentTarget, lesson.stableLessonId),
    lessonId: lesson.stableLessonId,
    reference,
    descriptor,
    writeOperationKey,
  };
}

/** Advances the real Media pointer while retaining the acquired revision's earlier exact binding. */
export async function replaceMdi006Pointer(
  database: LearningDatabase,
  original: Mdi006ProtectedFile,
  fixture: Mdi003FixtureFile,
): Promise<Mdi006Successor> {
  const base = original.course;
  const priorLesson = base.lessons[0];
  if (priorLesson?.provenance === undefined || fixture.kind !== original.reference.kind)
    throw new Error('Expected an exact same-kind successor to one acquired fixture lesson.');
  const draft: BindingCourse = {
    courseId: base.id,
    ownerId: base.ownerId,
    catalogSnapshotId: randomUUID(),
    lesson: {
      ...newBindingLesson(fixture.kind),
      stableLessonId: priorLesson.id,
      contentProvenanceId: priorLesson.provenance,
    },
  };
  const successor: FixtureCourse = {
    ...base,
    revisionId: draft.catalogSnapshotId,
    version: base.version + 1,
  };
  await database.source.transaction(async (manager) => {
    await manager.query(
      `INSERT INTO ${database.schema}.catalog_course_revisions
        (id, course_id, revision_number, kind, lifecycle, source_revision_id, base_course_version,
         minor_lineage_root_revision_id, title, price_amount, price_currency)
       VALUES ($1, $2, $3, 'MINOR', 'DRAFT', $4, $5, $6, 'MDI-006 successor', 0, 'USD')`,
      [
        successor.revisionId,
        base.id,
        successor.version,
        base.revisionId,
        base.version,
        base.rootId,
      ],
    );
    await manager.query(
      `INSERT INTO ${database.schema}.catalog_course_revision_lessons
        (course_revision_id, stable_lesson_id, title, lesson_order, content_provenance_id, media_source_kind)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        successor.revisionId,
        priorLesson.id,
        priorLesson.title,
        priorLesson.order,
        priorLesson.provenance,
        fixture.kind,
      ],
    );
  });
  const factory = new TypeOrmMediaImmutableContentFactory(database.source);
  const newAssociation = fileAssociation(draft);
  await expect(
    factory.activate({
      association: { ...newAssociation, courseRevisionId: base.revisionId },
      contentKind: original.reference.kind,
      contentRef: original.reference.contentRef,
      expectedContentVersion: 0,
    }),
  ).resolves.toEqual({
    kind: 'ACTIVATED',
    activeRef: original.reference.contentRef,
    contentVersion: 1,
  });
  const replacement = await finalizeFile(database, draft, fixture, 1);
  await expect(
    factory.activate({
      association: newAssociation,
      contentKind: replacement.reference.kind,
      contentRef: replacement.reference.contentRef,
      expectedContentVersion: 1,
    }),
  ).resolves.toEqual({
    kind: 'ACTIVATED',
    activeRef: replacement.reference.contentRef,
    contentVersion: 2,
  });
  return {
    course: successor,
    ...replacement,
    selectMinor: async () => {
      await database.source.transaction((manager) =>
        alignLocalPublication(manager, database.schema, successor, base.revisionId),
      );
      // The current producer is backed by legacy associations. Only this local fixture
      // gives it the exact immutable successor tuple, then runs ordinary MINOR preparation.
      const ready = {
        ...draft.lesson,
        contentRef: replacement.reference.contentRef,
        lessonContentVersion: replacement.reference.bindingVersion,
      };
      await insertMediaAssociation(database, draft, ready);
      await promoteFile(database, ready);
      await completePreparation(database, successor);
    },
  };
}

type LocalTextOrLegacyKind = 'IMMUTABLE_TEXT' | 'LEGACY_TEXT' | 'LEGACY_FILE';

export async function seedMdi006TextOrLegacy(
  database: LearningDatabase,
  learnerId: string,
  kind: LocalTextOrLegacyKind,
): Promise<string> {
  const lesson = newBindingLesson(kind === 'LEGACY_FILE' ? 'VIDEO' : 'TEXT');
  const draft = await insertBindingCourse(database, [lesson], false);
  const course = initialCourse(draft);
  await database.source.transaction((manager) =>
    alignLocalPublication(manager, database.schema, course),
  );
  if (kind !== 'IMMUTABLE_TEXT') {
    await insertMediaAssociation(database, draft, lesson);
    if (kind === 'LEGACY_FILE') await promoteFile(database, lesson);
  }
  const enrollmentTarget = await database.source.transaction(async (manager) => {
    if (kind === 'IMMUTABLE_TEXT') {
      const result = await TypeOrmMediaImmutableContentFactory.withAdmittedTransaction(manager, {
        actorId: draft.ownerId,
        ownerId: draft.ownerId,
        contentKind: 'TEXT',
        association: fileAssociation(draft),
      }).reserveText({ idempotencyKey: randomUUID(), markdown: 'Immutable protected TEXT.' });
      if (result.kind !== 'CREATED')
        throw new Error(`TEXT fixture reservation returned ${result.kind}.`);
      await alignLocalSeal(manager, database.schema, draft, result.reference);
    } else {
      await TypeOrmCatalogMediaBindingFactory.withManager(manager).sealService.sealForAcquisition({
        catalogSnapshotId: course.revisionId,
      });
    }
    return enroll(manager, course, learnerId);
  });
  return mdi006ContentPath(enrollmentTarget, lesson.stableLessonId);
}

function initialCourse(draft: BindingCourse): FixtureCourse {
  return {
    id: draft.courseId,
    ownerId: draft.ownerId,
    revisionId: draft.catalogSnapshotId,
    version: 1,
    rootId: draft.catalogSnapshotId,
    lessons: [
      {
        id: draft.lesson.stableLessonId,
        title: 'MDI-006 fixture',
        order: 0,
        provenance: requireProvenance(draft),
      },
    ],
  };
}

async function enroll(
  manager: EntityManager,
  course: FixtureCourse,
  learnerId: string,
): Promise<string> {
  const result = await LearningCapturedAcquisitionScopeFactory.withManager({
    manager,
  }).scope.grantCapturedAcquisition.grantCapturedAcquisition(captureFor(learnerId, course));
  if (result.outcome !== 'CREATED') throw new Error('Expected the captured fixture enrollment.');
  return result.enrollmentId;
}

type FinalizedFixture = Pick<Mdi006ProtectedFile, 'reference' | 'descriptor' | 'writeOperationKey'>;

async function finalizeFile(
  database: LearningDatabase,
  draft: BindingCourse,
  fixture: Mdi003FixtureFile,
  expectedPresentationVersion = 0,
): Promise<FinalizedFixture> {
  const composer = new TypeOrmMediaFileFinalizationComposer(
    database.source,
    fixtureIngress(fixture),
  );
  const reserved = await database.source.transaction((manager) =>
    composer.reserveInAdmission(
      manager,
      {
        actorId: draft.ownerId,
        ownerId: draft.ownerId,
        association: fileAssociation(draft),
        contentKind: fixture.kind,
      },
      {
        idempotencyKey: randomUUID(),
        kind: fixture.kind,
        expectedPresentationVersion,
        expectedSha256: fixture.sha256,
        expectedByteLength: fixture.byteLength,
        expiresAt: new Date(Date.now() + 600_000),
      },
    ),
  );
  if (reserved.kind !== 'CREATED')
    throw new Error(`Fixture reservation returned ${reserved.kind}.`);
  const { reference } = reserved;
  const allocated = await composer.enqueueCommittedReservation(
    reserved,
    Readable.from([fixture.bytes]),
  );
  if (allocated.kind !== 'ENQUEUED') throw new Error(`Fixture enqueue returned ${allocated.kind}.`);
  await expect(composer.advance(allocated.receipt)).resolves.toMatchObject({ kind: 'COMPLETED' });
  const write = await recoverStage(composer, reference, 'WRITE');
  await expect(composer.advance(write)).resolves.toMatchObject({ kind: 'COMPLETED' });
  const finalize = await recoverStage(composer, reference, 'FINALIZE');
  await expect(composer.advance(finalize)).resolves.toMatchObject({
    kind: 'COMPLETED',
    ready: { kind: 'RECORDED', reference },
  });
  const rows = await database.source.query<CommittedFileEvidence[]>(
    `SELECT r.id AS "receiptId", r.object_identity AS "objectIdentity",
            encode(sha256(b.bytes), 'hex') AS digest, octet_length(b.bytes) AS length,
            b.operation_key AS "writeOperationKey"
     FROM ${database.schema}.media_immutable_content g
     JOIN ${database.schema}.media_finalize_receipts r ON r.id = g.ready_receipt_id AND r.generation_id = g.id
     JOIN ${database.schema}.media_file_effect_bytes b ON b.generation_id = g.id
     WHERE g.id = $1 AND g.content_kind = $2 AND g.state = 'READY' AND r.stage = 'FINALIZE'
       AND r.status = 'VERIFIED' AND r.consumed_at IS NOT NULL
       AND r.sha256 = b.sha256 AND r.byte_length = b.byte_length`,
    [reference.generationId, fixture.kind],
  );
  const committed = rows[0];
  if (rows.length !== 1 || committed === undefined)
    throw new Error('Expected unique durable READY evidence.');
  expect(committed).toMatchObject({
    digest: fixture.sha256,
    length: fixture.byteLength,
    writeOperationKey: write.operationKey,
  });
  return {
    reference,
    descriptor: {
      contentKind: fixture.kind,
      generationId: reference.generationId,
      receiptId: committed.receiptId,
      objectIdentity: committed.objectIdentity,
      sha256: committed.digest,
      byteLength: committed.length,
    },
    writeOperationKey: committed.writeOperationKey,
  };
}

function fileAssociation(draft: BindingCourse): MediaLessonAssociation {
  return {
    courseId: draft.courseId,
    courseRevisionId: draft.catalogSnapshotId,
    stableLessonId: draft.lesson.stableLessonId,
    contentProvenanceId: requireProvenance(draft),
  };
}

async function recoverStage(
  composer: TypeOrmMediaFileFinalizationComposer,
  reference: MediaFileGenerationRef,
  stage: MediaFileEffectStage,
) {
  const recovered = await composer.recover({ generationId: reference.generationId, stage });
  if (recovered.kind !== 'RECOVERED')
    throw new Error(`Fixture ${stage} recovery returned ${recovered.kind}.`);
  return recovered.receipt;
}

function fixtureIngress(fixture: Mdi003FixtureFile): MediaSourceIngressPort {
  return {
    reserve: async (kind, byteLength) => {
      if (kind !== fixture.kind || byteLength !== fixture.byteLength) return null;
      let staged = false;
      return {
        validate: async (body, expected, signal) => {
          const digest = createHash('sha256');
          let length = 0;
          for await (const chunk of body) {
            signal.throwIfAborted();
            if (!Buffer.isBuffer(chunk) || length + chunk.length > byteLength)
              return { kind: 'refused', reason: 'INVALID_INPUT' };
            digest.update(chunk);
            length += chunk.length;
          }
          signal.throwIfAborted();
          if (
            length !== byteLength ||
            expected.kind !== kind ||
            expected.byteLength !== byteLength ||
            expected.sha256 !== fixture.sha256 ||
            digest.digest('hex') !== fixture.sha256
          )
            return { kind: 'refused', reason: 'INVALID_INPUT' };
          staged = true;
          return { kind: 'ok', value: expected };
        },
        openReadStream: () => {
          if (!staged) throw new Error('The exact fixture ingress was not verified.');
          return Readable.from([fixture.bytes]);
        },
        release: async () => {
          staged = false;
        },
      };
    },
  };
}

/** Test-local alignment of publication state, deliberately outside the production authoring chain. */
async function alignLocalPublication(
  manager: EntityManager,
  schema: string,
  course: FixtureCourse,
  previousId?: string,
): Promise<void> {
  const history = randomUUID();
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
      previousId ?? null,
      course.ownerId,
      course.version,
      previousId === undefined ? 'FIRST_PUBLICATION' : 'LATER_PUBLICATION',
    ],
  );
  if (previousId !== undefined) {
    await manager.query(
      `UPDATE ${schema}.catalog_course_public_visibility_states SET course_version = $2 WHERE course_id = $1`,
      [course.id, course.version],
    );
    return;
  }
  await manager.query(
    `INSERT INTO ${schema}.catalog_course_public_listings (course_id, publication_history_id) VALUES ($1, $2)`,
    [course.id, history],
  );
  await manager.query(
    `INSERT INTO ${schema}.catalog_course_public_visibility_states
       (course_id, listing_state, listing_reason, restriction_scope, restriction_reason, course_version, marker_history_id, source_kind)
     VALUES ($1, 'LISTED', 'NONE', 'NONE', 'NONE', 1, $2, 'INITIAL_MARKER')`,
    [course.id, history],
  );
}

/** Only this test publication's immutable Catalog seal is aligned to the committed FILE generation. */
async function alignLocalSeal(
  manager: EntityManager,
  schema: string,
  draft: BindingCourse,
  reference: MediaImmutableContentRef,
): Promise<void> {
  await manager.query(
    `INSERT INTO ${schema}.catalog_media_bindings
      (catalog_snapshot_id, stable_lesson_id, content_provenance_id, content_ref, lesson_content_version, content_kind)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      draft.catalogSnapshotId,
      draft.lesson.stableLessonId,
      requireProvenance(draft),
      reference.contentRef,
      reference.bindingVersion,
      reference.kind,
    ],
  );
  await manager.query(
    `INSERT INTO ${schema}.catalog_media_binding_seals
      (catalog_snapshot_id, membership_count, binding_count, absence_count) VALUES ($1, 1, 1, 0)`,
    [draft.catalogSnapshotId],
  );
}

function requireProvenance(course: BindingCourse): string {
  const provenance = course.lesson.contentProvenanceId;
  if (provenance === null) throw new Error('Expected exact fixture lesson provenance.');
  return provenance;
}
