import { randomUUID } from 'node:crypto';

import type { DataSource, EntityManager, QueryRunner } from 'typeorm';

import { CatalogAuthoringService } from '../../src/modules/catalog/application/services/catalog-authoring.service';
import { TypeOrmCatalogTransactionAdapter } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-transaction.adapter';
import { TypeOrmAccessCapabilityRepository } from '../../src/modules/identity/infrastructure/persistence/repositories/typeorm-access-capability.repository';
import { TypeOrmUserRepository } from '../../src/modules/identity/infrastructure/persistence/repositories/typeorm-user.repository';
import type { MediaLessonAssociation } from '../../src/modules/media/application/contracts/media-immutable-content.contracts';
import type {
  MediaStartSelector,
  StartInstructorLessonContentCommand,
} from '../../src/modules/media/application/contracts/media-start-admission.contracts';
import {
  type BindingCourse,
  type BindingLesson,
  insertBindingCourse,
  newBindingLesson,
} from '../catalog/catalog-media-binding.fixture';
import { backendPid } from '../fixtures/catalog-publication-lock.fixture';
import {
  afterRunnerQuery,
  beforeRunnerQuery,
  testLatch,
  type TestLatch,
} from '../learning/learning.fixture';
import type { MediaTestDatabase, MediaTestKind } from './mdi-001.fixture';
import { MDI003_PDF_FIXTURE } from './mdi-003.fixture';

export interface StartFixture extends BindingCourse {
  readonly lessons: readonly BindingLesson[];
}

type GrantAction = 'grant' | 'revoke';
type PausePhase = 'before' | 'after';

export interface QueryPause {
  readonly latch: TestLatch;
  pid(): number;
  dispose(): void;
}

const EFFECT_TABLES = [
  'media_upload_sessions',
  'media_effect_intents',
  'media_stage_fences',
  'media_finalize_receipts',
  'media_file_effect_operations',
  'media_file_effect_outbox',
  'media_file_effect_work_receipts',
  'media_file_effect_sources',
  'media_file_effect_bytes',
  'media_file_effect_recovery_probes',
] as const;

export function authoring(source: DataSource): CatalogAuthoringService {
  return new CatalogAuthoringService(new TypeOrmCatalogTransactionAdapter(source));
}

export async function initialDraft(
  database: MediaTestDatabase,
  kinds: readonly (MediaTestKind | null)[],
  grant = true,
): Promise<StartFixture> {
  const lessons = kinds.map(newBindingLesson);
  const draft = await insertBindingCourse(database, lessons, false);
  await database.source.query(
    `UPDATE ${database.schema}.catalog_courses SET current_initial_candidate_id = $2 WHERE id = $1`,
    [draft.courseId, draft.catalogSnapshotId],
  );
  if (grant)
    await database.source.transaction((manager) => grantAction(manager, draft.ownerId, 'grant'));
  return { ...draft, lessons };
}

export async function publishedCourse(database: MediaTestDatabase): Promise<BindingCourse> {
  const source = await insertBindingCourse(database, [newBindingLesson('TEXT')]);
  await database.source.transaction((manager) => grantAction(manager, source.ownerId, 'grant'));
  return source;
}

export async function laterDraft(
  database: MediaTestDatabase,
  source: BindingCourse,
  label: string,
): Promise<BindingCourse> {
  const result = await authoring(database.source).requestLater({
    actorId: source.ownerId,
    courseId: source.courseId,
    basePublishedRevisionId: source.catalogSnapshotId,
    snapshot: {
      title: label,
      description: null,
      priceAmount: 0,
      priceCurrency: 'USD',
      lessons: [
        {
          title: label,
          order: 0,
          stableLessonId: source.lesson.stableLessonId,
          contentProvenanceId: null,
          mediaSource: { kind: 'NEW_TEXT', markdown: label },
        },
      ],
    },
  });
  if (result.kind !== 'requested') throw new Error(`Expected real later DRAFT, got ${result.kind}`);
  const catalogSnapshotId = result.revision.revisionId;
  const [membership]: readonly { content_provenance_id: string }[] = await database.observer.query(
    `SELECT content_provenance_id FROM ${database.schema}.catalog_course_revision_lessons
      WHERE course_revision_id = $1 AND stable_lesson_id = $2 AND media_source_kind = 'TEXT'`,
    [catalogSnapshotId, source.lesson.stableLessonId],
  );
  if (typeof membership?.content_provenance_id !== 'string')
    throw new Error('Missing exact later membership.');
  return {
    ...source,
    catalogSnapshotId,
    lesson: { ...source.lesson, contentProvenanceId: membership.content_provenance_id },
  };
}

export async function grantAction(
  manager: EntityManager,
  userId: string,
  action: GrantAction,
): Promise<void> {
  await new TypeOrmUserRepository(manager).findLockedByIds([userId]);
  await new TypeOrmAccessCapabilityRepository(manager).applyTransition({
    userId,
    capability: 'instructor',
    beforeActive: action === 'revoke',
    afterActive: action === 'grant',
    action,
  });
}

export function selector(draft: BindingCourse, lesson = draft.lesson): MediaStartSelector {
  return {
    courseId: draft.courseId,
    targetRevisionId: draft.catalogSnapshotId,
    stableLessonId: lesson.stableLessonId,
  };
}

export function textStart(
  draft: BindingCourse,
  lesson = draft.lesson,
  key: string = randomUUID(),
): StartInstructorLessonContentCommand {
  return {
    actor: { actorId: draft.ownerId },
    selector: selector(draft, lesson),
    candidate: {
      kind: 'TEXT',
      reservation: { idempotencyKey: key, markdown: 'Verified START document' },
    },
  } as const;
}

export function fileStart(
  draft: BindingCourse,
  expectedPresentationVersion = 0,
): StartInstructorLessonContentCommand {
  return {
    actor: { actorId: draft.ownerId },
    selector: selector(draft),
    candidate: {
      kind: 'FILE',
      reservation: {
        idempotencyKey: randomUUID(),
        kind: 'PDF',
        expectedPresentationVersion,
        expectedSha256: MDI003_PDF_FIXTURE.sha256,
        expectedByteLength: MDI003_PDF_FIXTURE.byteLength,
        expiresAt: new Date(Date.now() + 600_000),
      },
    },
  } as const;
}

export function association(draft: BindingCourse): MediaLessonAssociation {
  const provenance = draft.lesson.contentProvenanceId;
  if (provenance === null) throw new Error('Expected a declared Media membership.');
  return {
    courseId: draft.courseId,
    courseRevisionId: draft.catalogSnapshotId,
    stableLessonId: draft.lesson.stableLessonId,
    contentProvenanceId: provenance,
  };
}

export function reservations(database: MediaTestDatabase, courseId: string): Promise<unknown> {
  return database.observer.query(
    `SELECT course_revision_id, stable_lesson_id, content_provenance_id, content_kind,
            owner_id, idempotency_key, state, content_ref
     FROM ${database.schema}.media_immutable_content WHERE course_id = $1 ORDER BY ordinal, id`,
    [courseId],
  );
}

export function catalogState(database: MediaTestDatabase, courseId: string): Promise<unknown> {
  const { schema } = database;
  return database.observer.query(
    `SELECT to_jsonb(course) AS course,
       (SELECT jsonb_agg(to_jsonb(revision) ORDER BY revision.revision_number)
          FROM ${schema}.catalog_course_revisions revision WHERE revision.course_id = course.id) AS revisions,
       (SELECT jsonb_agg(to_jsonb(lesson) ORDER BY lesson.course_revision_id, lesson.lesson_order)
          FROM ${schema}.catalog_course_revision_lessons lesson JOIN ${schema}.catalog_course_revisions revision
          ON lesson.course_revision_id = revision.id WHERE revision.course_id = course.id) AS lessons,
       (SELECT jsonb_agg(to_jsonb(source) ORDER BY source.id)
          FROM ${schema}.media_source_associations source WHERE source.course_id = course.id) AS legacy_sources,
       (SELECT jsonb_agg(to_jsonb(binding) ORDER BY binding.catalog_snapshot_id, binding.stable_lesson_id)
          FROM ${schema}.catalog_media_bindings binding JOIN ${schema}.catalog_course_revisions revision
          ON binding.catalog_snapshot_id = revision.id WHERE revision.course_id = course.id) AS bindings
     FROM ${schema}.catalog_courses course WHERE course.id = $1`,
    [courseId],
  );
}

export async function effectCounts(database: MediaTestDatabase): Promise<unknown> {
  const names = [...EFFECT_TABLES, 'media_presentation_pointers'];
  const counts = names.map(
    (table) => `(SELECT count(*)::int FROM ${database.schema}.${table}) AS ${table}`,
  );
  return database.observer.query(`SELECT ${counts.join(', ')}`);
}

export async function effectsFor(
  database: MediaTestDatabase,
  generationId: string,
): Promise<unknown> {
  const facts = EFFECT_TABLES.map(
    (table) => `(SELECT jsonb_agg(to_jsonb(fact) ORDER BY to_jsonb(fact)::text)
     FROM ${database.schema}.${table} fact WHERE fact.generation_id = $1) AS ${table}`,
  );
  return database.observer.query(`SELECT ${facts.join(', ')}`, [generationId]);
}

/** The real query executes with its original arguments and result; the probe only pauses it. */
export function pauseQuery(source: DataSource, sqlPattern: RegExp, phase: PausePhase): QueryPause {
  const latch = testLatch();
  const createRunner = source.createQueryRunner.bind(source);
  let matchedPid: number | undefined;
  const intercept = phase === 'before' ? beforeRunnerQuery : afterRunnerQuery;
  const observers: jest.SpyInstance[] = [];
  const observeRunner = (runner: QueryRunner): void => {
    observers.push(
      intercept(runner, async (sql) => {
        if (!sqlPattern.test(sql) || matchedPid !== undefined) return;
        matchedPid = await backendPid(runner);
        await latch.pause();
      }),
    );
  };
  const factory = jest.spyOn(source, 'createQueryRunner').mockImplementation((mode) => {
    const runner = createRunner(mode);
    observeRunner(runner);
    return runner;
  });
  return {
    latch,
    pid: (): number => {
      if (matchedPid === undefined) throw new Error('Expected paused operation PID.');
      return matchedPid;
    },
    dispose: (): void => {
      latch.release();
      factory.mockRestore();
      for (const observer of observers) observer.mockRestore();
    },
  };
}
