import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';

import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import request, { Response, Test } from 'supertest';
import { DataSource, QueryRunner } from 'typeorm';

import { AppModule } from '../../src/app.module';
import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import type {
  MediaCatalogBindingBatchEntry,
  MediaCatalogBindingBatchResult,
  MediaCatalogBindingBridge,
} from '../../src/modules/media/application/contracts/media-catalog-binding.contracts';
import { TypeOrmMediaCatalogBindingFactory } from '../../src/modules/media/infrastructure/persistence/typeorm-media-catalog-binding.factory';
import { configureApplication } from '../../src/main';
import {
  expectCatalogMediaSources,
  INVALID_MEDIA_SOURCE_LESSONS,
  MEDIA_SOURCE_LESSONS,
  TEXT_SOURCE_LESSON,
  readMediaMemberships,
  readMediaAuthoringRowCounts,
} from '../fixtures/catalog-media-source.fixture';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  IsolatedPostgresPlan,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';

const ORIGIN = 'http://localhost:4200';
const PASSWORD = 'literal valid password';

interface AuthenticatedActor {
  readonly cookie: string;
  readonly csrfToken: string;
  readonly userId: string;
}

interface InitialCourseResponse {
  readonly courseId: string;
  readonly courseVersion: number;
  readonly currentInitialCandidateId: string;
}

interface CourseInput {
  readonly title: string;
  readonly description: null;
  readonly price: { readonly amount: number; readonly currency: string };
  readonly lessons: readonly CourseLessonInput[];
}

interface CourseLessonInput {
  readonly title: string;
  readonly order: number;
  readonly contentProvenanceId: null;
}

interface UnattachedDraft {
  readonly courseId: string;
  readonly revisionId: string;
}

interface CatalogLockActivityRow {
  readonly blocked_by_locker?: unknown;
}

describe('Catalog initial authoring HTTP', () => {
  let app: INestApplication;
  let observer: DataSource;
  let plan: IsolatedPostgresPlan;
  let cleanup: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    plan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(randomBytes(32).toString('hex'), await loopbackPort()),
    );
    const run = await startIsolatedPostgres(plan);
    cleanup = (): Promise<void> => run.cleanup();
    await run.migrate({ createDataSource: createIdentityDataSource });
    applyEnvironment(plan);
    observer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await observer.initialize();
  });

  beforeEach(async () => {
    app = await NestFactory.create(AppModule, { abortOnError: false, logger: false });
    configureApplication(app);
    await app.init();
  });

  afterEach(async () => {
    if (app !== undefined) await app.close();
  });

  afterAll(async () => {
    const results = await Promise.allSettled([
      observer?.isInitialized ? observer.destroy() : Promise.resolve(),
      cleanup?.() ?? Promise.resolve(),
    ]);
    const failed = results.find((result) => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  });

  it('C1 creates a generation-one INITIAL draft for an authenticated instructor', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const response = await request(app.getHttpServer())
      .post('/api/v1/courses')
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({
        title: 'First immutable course',
        description: null,
        price: { amount: 0, currency: 'USD' },
        lessons: [{ title: 'First lesson', order: 0, contentProvenanceId: null }],
      })
      .expect(201);

    expect(response.body.data).toEqual(
      expect.objectContaining({
        courseId: expect.any(String),
        ownerId: instructor.userId,
        currentInitialCandidateId: expect.any(String),
        currentPublishedRevisionId: null,
        courseVersion: expect.any(Number),
        updatedAt: expect.any(String),
      }),
    );
    await expectInitialSnapshot(
      observer,
      plan,
      response.body.data,
      instructor.userId,
      'First immutable course',
    );
  });

  it('accepts a valid NEW_FILE declaration on the mounted initial authoring route', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const legacy = await createInitialCourse(app, instructor, 'Legacy authoring control');
    await expectInitialSnapshot(
      observer,
      plan,
      legacy,
      instructor.userId,
      'Legacy authoring control',
    );

    const response = await request(app.getHttpServer())
      .post('/api/v1/courses')
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({
        ...createCourseInput(),
        title: 'File declaration draft',
        lessons: [
          {
            title: 'Video lesson',
            order: 0,
            mediaSource: {
              kind: 'NEW_FILE',
              contentKind: 'VIDEO',
              expectedSha256: 'a'.repeat(64),
              expectedByteLength: 4096,
            },
          },
        ],
      });

    expect({
      status: response.status,
      problem: response.type === 'application/problem+json' ? response.body : undefined,
    }).toEqual({ status: 201, problem: undefined });
    expect(response.body.data).toEqual(
      expect.objectContaining({
        courseId: expect.any(String),
        ownerId: instructor.userId,
        currentInitialCandidateId: expect.any(String),
        currentPublishedRevisionId: null,
      }),
    );
    const membership = await observer.query(
      `SELECT revision.lifecycle, lesson.stable_lesson_id, lesson.content_provenance_id
       FROM "${plan.schemaName}".catalog_course_revision_lessons lesson
       JOIN "${plan.schemaName}".catalog_course_revisions revision ON revision.id = lesson.course_revision_id
       WHERE revision.id = $1 AND revision.course_id = $2`,
      [response.body.data.currentInitialCandidateId, response.body.data.courseId],
    );
    expect(membership).toEqual([
      {
        lifecycle: 'DRAFT',
        stable_lesson_id: expect.stringMatching(/.+/),
        content_provenance_id: expect.stringMatching(/.+/),
      },
    ]);
  });

  it('persists fresh exact VIDEO, PDF and TEXT identities on create and replacement', async () => {
    const owner = await createInstructor(app, observer, plan);
    const otherInstructor = await createInstructor(app, observer, plan);
    const create = await postMediaAuthoring(
      app,
      owner,
      '/api/v1/courses',
      MEDIA_SOURCE_LESSONS,
    ).expect(201);
    const original: InitialCourseResponse = create.body.data;
    await expectCatalogMediaSources(observer, plan.schemaName, {
      courseId: original.courseId,
      revisionId: original.currentInitialCandidateId,
    });
    const originalLessons = await readMediaMemberships(
      observer,
      plan.schemaName,
      original.currentInitialCandidateId,
    );
    const replacementUrl = `/api/v1/courses/${original.courseId}/initial-candidates/${original.currentInitialCandidateId}/replace`;
    const beforeForeign = await readMediaAuthoringRowCounts(observer, plan.schemaName);
    await postMediaAuthoring(app, otherInstructor, replacementUrl, MEDIA_SOURCE_LESSONS).expect(
      403,
    );
    expect(await readMediaAuthoringRowCounts(observer, plan.schemaName)).toEqual(beforeForeign);

    const replaced = await postMediaAuthoring(
      app,
      owner,
      replacementUrl,
      MEDIA_SOURCE_LESSONS,
    ).expect(201);
    expect(replaced.body.data.courseId).toBe(original.courseId);
    const newRevisionId = replaced.body.data.currentInitialCandidateId;
    expect(newRevisionId).not.toBe(original.currentInitialCandidateId);
    await expectCatalogMediaSources(observer, plan.schemaName, {
      courseId: original.courseId,
      revisionId: newRevisionId,
    });
    const replacementLessons = await readMediaMemberships(observer, plan.schemaName, newRevisionId);
    for (const member of replacementLessons) {
      expect(originalLessons.map((lesson) => lesson.stable_lesson_id)).not.toContain(
        member.stable_lesson_id,
      );
      expect(originalLessons.map((lesson) => lesson.content_provenance_id)).not.toContain(
        member.content_provenance_id,
      );
    }
    expect(
      await readMediaMemberships(observer, plan.schemaName, original.currentInitialCandidateId),
    ).toEqual(originalLessons);
    await expectCatalogMediaSources(observer, plan.schemaName, {
      courseId: original.courseId,
      revisionId: original.currentInitialCandidateId,
    });
  });

  it('rejects malformed mixed declarations on create and replace without changing legacy rows', async () => {
    const owner = await createInstructor(app, observer, plan);
    const legacy = await postMediaAuthoring(app, owner, '/api/v1/courses', [
      { title: 'Omitted provenance', order: 0 },
      { title: 'Explicit null provenance', order: 1, contentProvenanceId: null },
      { title: 'Opaque provenance', order: 2, contentProvenanceId: 'Legacy-Opaque' },
    ]).expect(201);
    const original: InitialCourseResponse = legacy.body.data;
    const readOriginal = async (): Promise<unknown> =>
      readMediaMemberships(observer, plan.schemaName, original.currentInitialCandidateId);
    const originalLessons = await readOriginal();
    expect(originalLessons).toEqual(
      [null, null, 'Legacy-Opaque'].map((content_provenance_id) =>
        expect.objectContaining({ content_provenance_id }),
      ),
    );
    const paths = [
      '/api/v1/courses',
      `/api/v1/courses/${original.courseId}/initial-candidates/${original.currentInitialCandidateId}/replace`,
    ];
    const before = await readMediaAuthoringRowCounts(observer, plan.schemaName);
    for (const path of paths) {
      for (const invalid of INVALID_MEDIA_SOURCE_LESSONS) {
        const response = await postMediaAuthoring(app, owner, path, [
          ...MEDIA_SOURCE_LESSONS,
          invalid,
        ]).expect(400);
        expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
        expect(response.body.code).toBe('REQUEST_INVALID');
      }
    }
    expect(await readMediaAuthoringRowCounts(observer, plan.schemaName)).toEqual(before);
    expect(await readOriginal()).toEqual(originalLessons);
    expect(
      await observer.query(
        `SELECT current_initial_candidate_id FROM "${plan.schemaName}".catalog_courses WHERE id = $1`,
        [original.courseId],
      ),
    ).toEqual([{ current_initial_candidate_id: original.currentInitialCandidateId }]);
  });

  it('rolls back the whole snapshot when Media association commit fails', async () => {
    const owner = await createInstructor(app, observer, plan);
    const before = await readMediaAuthoringRowCounts(observer, plan.schemaName);
    await observer.query(`CREATE SEQUENCE "${plan.schemaName}".media_commit_reached`);
    try {
      await observer.query(
        `CREATE FUNCTION "${plan.schemaName}".force_media_commit_failure() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
           PERFORM nextval('"${plan.schemaName}".media_commit_reached');
           RAISE EXCEPTION 'forced Media association commit failure';
         END;
         $$`,
      );
      await observer.query(
        `CREATE CONSTRAINT TRIGGER media_commit_failure AFTER INSERT ON "${plan.schemaName}".media_source_associations
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
         EXECUTE FUNCTION "${plan.schemaName}".force_media_commit_failure()`,
      );
      await postMediaAuthoring(app, owner, '/api/v1/courses', MEDIA_SOURCE_LESSONS).expect(500);
      expect(
        await observer.query(`SELECT is_called FROM "${plan.schemaName}".media_commit_reached`),
      ).toEqual([{ is_called: true }]);
      expect(await readMediaAuthoringRowCounts(observer, plan.schemaName)).toEqual(before);
    } finally {
      await observer.query(
        `DROP TRIGGER IF EXISTS media_commit_failure ON "${plan.schemaName}".media_source_associations`,
      );
      await observer.query(
        `DROP FUNCTION IF EXISTS "${plan.schemaName}".force_media_commit_failure()`,
      );
      await observer.query(`DROP SEQUENCE "${plan.schemaName}".media_commit_reached`);
    }
  });

  it('initial submit blocks pending files and preserves the lifecycle response for ready TEXT', async () => {
    const owner = await createInstructor(app, observer, plan);
    const create = await postMediaAuthoring(
      app,
      owner,
      '/api/v1/courses',
      MEDIA_SOURCE_LESSONS,
    ).expect(201);
    const draft: InitialCourseResponse = create.body.data;
    const submitUrl = `/api/v1/courses/${draft.courseId}/revisions/${draft.currentInitialCandidateId}/submit`;
    const blocked = await postMediaAuthoring(app, owner, submitUrl).expect(409);
    expect(blocked.body.code).toBe('MEDIA_SOURCE_NOT_READY');
    expect(
      await observer.query(
        `SELECT lifecycle, submitted_at FROM "${plan.schemaName}".catalog_course_revisions WHERE id = $1`,
        [draft.currentInitialCandidateId],
      ),
    ).toEqual([{ lifecycle: 'DRAFT', submitted_at: null }]);

    const ready = await postMediaAuthoring(app, owner, '/api/v1/courses', [
      { ...TEXT_SOURCE_LESSON, order: 0 },
    ]).expect(201);
    const textDraft: InitialCourseResponse = ready.body.data;
    const submitted = await postMediaAuthoring(
      app,
      owner,
      `/api/v1/courses/${textDraft.courseId}/revisions/${textDraft.currentInitialCandidateId}/submit`,
    ).expect(200);
    expect(submitted.body.data).toEqual(
      expect.objectContaining({
        courseId: textDraft.courseId,
        revisionId: textDraft.currentInitialCandidateId,
        lifecycle: 'SUBMITTED',
      }),
    );
  });

  it('supplier correlates the historical revision with a different or null current pointer', async () => {
    const owner = await createInstructor(app, observer, plan);
    const first = await postMediaAuthoring(app, owner, '/api/v1/courses', [
      ...MEDIA_SOURCE_LESSONS,
      { title: 'Legacy empty provenance', order: 3, contentProvenanceId: '' },
    ]).expect(201);
    const original: InitialCourseResponse = first.body.data;
    const replacement = await postMediaAuthoring(
      app,
      owner,
      `/api/v1/courses/${original.courseId}/initial-candidates/${original.currentInitialCandidateId}/replace`,
      MEDIA_SOURCE_LESSONS,
    ).expect(201);
    const current: InitialCourseResponse = replacement.body.data;
    expect(current.currentInitialCandidateId).not.toBe(original.currentInitialCandidateId);
    const [video, pdf, text, empty] = await readMediaBindingEntries(
      observer,
      plan,
      original.currentInitialCandidateId,
    );
    const [other] = await readMediaBindingEntries(
      observer,
      plan,
      current.currentInitialCandidateId,
    );
    if (
      video === undefined ||
      pdf === undefined ||
      text === undefined ||
      empty === undefined ||
      other === undefined
    ) {
      throw new Error('Expected original and replacement producer memberships.');
    }
    expect(empty.contentProvenanceId).toBe('');
    const stored = await observer.query(
      `SELECT content_ref FROM "${plan.schemaName}".media_source_associations
       WHERE course_revision_id = $1 AND stable_lesson_id = $2`,
      [original.currentInitialCandidateId, text.stableLessonId],
    );
    expect(stored).toEqual([{ content_ref: expect.stringMatching(/^.{1,512}$/) }]);
    const ready = {
      ...text,
      kind: 'READY',
      contentKind: 'TEXT',
      contentRef: stored[0]?.content_ref,
      lessonContentVersion: 0,
    };
    const absent = { stableLessonId: video.stableLessonId, contentProvenanceId: null };
    const emptyAsNull = { ...empty, contentProvenanceId: null };
    const wrongRevision = { ...other };
    const wrongLesson = {
      stableLessonId: video.stableLessonId,
      contentProvenanceId: text.contentProvenanceId,
    };
    const remaining = Array.from({ length: 257 }, () => ({
      stableLessonId: randomUUID(),
      contentProvenanceId: null,
    }));
    const requestEntries = [
      pdf,
      absent,
      text,
      wrongRevision,
      empty,
      emptyAsNull,
      wrongLesson,
      video,
      ...remaining,
    ];
    const observation = {
      kind: 'RESOLVED',
      observations: [
        { ...pdf, kind: 'NOT_READY' },
        { ...absent, kind: 'ABSENT' },
        ready,
        { ...wrongRevision, kind: 'TYPE_MISMATCH' },
        { ...empty, kind: 'TYPE_MISMATCH' },
        { ...emptyAsNull, kind: 'ABSENT' },
        { ...wrongLesson, kind: 'TYPE_MISMATCH' },
        { ...video, kind: 'NOT_READY' },
        ...remaining.map((entry) => ({ ...entry, kind: 'ABSENT' })),
      ],
    };
    const before = await readMediaAuthoringRowCounts(observer, plan.schemaName);
    const runner = observer.createQueryRunner();
    try {
      await runner.startTransaction();
      await runner.query('SET TRANSACTION READ ONLY');
      const bridge = mediaBindingBridge(runner, original.currentInitialCandidateId);
      expect(await bridge.resolveBatch({ entries: requestEntries })).toEqual(observation);
      expect(await bridge.resolveBatch({ entries: [text] })).toEqual({
        kind: 'RESOLVED',
        observations: [ready],
      });
      await runner.rollbackTransaction();
      expect(await bridge.resolveBatch({ entries: [text] })).toEqual({ kind: 'UNAVAILABLE' });

      await runner.startTransaction();
      await runner.query(
        `UPDATE "${plan.schemaName}".catalog_courses
         SET current_initial_candidate_id = NULL WHERE id = $1`,
        [original.courseId],
      );
      const pointer = await runner.query(
        `SELECT current_initial_candidate_id FROM "${plan.schemaName}".catalog_courses WHERE id = $1`,
        [original.courseId],
      );
      expect(pointer).toEqual([{ current_initial_candidate_id: null }]);
      expect(
        await mediaBindingBridge(runner, original.currentInitialCandidateId).resolveBatch({
          entries: requestEntries,
        }),
      ).toEqual(observation);
    } finally {
      await closeMediaQueryRunner(runner);
    }
    await expectCurrentCandidate(
      observer,
      plan,
      original.courseId,
      current.currentInitialCandidateId,
    );
    expect(await readMediaAuthoringRowCounts(observer, plan.schemaName)).toEqual(before);
  });

  it('supplier uses the supplied transaction and checks case and safe binding versions', async () => {
    const owner = await createInstructor(app, observer, plan);
    const draft = await createUnattachedDraft(observer, plan, owner.userId);
    const before = await readMediaAuthoringRowCounts(observer, plan.schemaName);
    const writer = observer.createQueryRunner();
    const reader = observer.createQueryRunner();
    try {
      await writer.startTransaction();
      await reader.startTransaction();
      expect(await databaseBackendPid(writer)).not.toBe(await databaseBackendPid(reader));
      const maximum = { stableLessonId: randomUUID(), contentProvenanceId: 'Maximum-Opaque' };
      const mixed = { stableLessonId: randomUUID(), contentProvenanceId: 'Exact-Opaque' };
      const maxRef = await insertTextAssociation(
        writer,
        plan,
        draft,
        maximum,
        0,
        '9007199254740991',
      );
      const mixedRef = await insertTextAssociation(writer, plan, draft, mixed, 1, '0');
      const caseMismatch = { ...mixed, contentProvenanceId: 'exact-opaque' };
      const entries = [mixed, caseMismatch, maximum];
      expect(await mediaBindingBridge(writer, draft.revisionId).resolveBatch({ entries })).toEqual({
        kind: 'RESOLVED',
        observations: [
          {
            ...mixed,
            kind: 'READY',
            contentKind: 'TEXT',
            contentRef: mixedRef,
            lessonContentVersion: 0,
          },
          { ...caseMismatch, kind: 'TYPE_MISMATCH' },
          {
            ...maximum,
            kind: 'READY',
            contentKind: 'TEXT',
            contentRef: maxRef,
            lessonContentVersion: Number.MAX_SAFE_INTEGER,
          },
        ],
      });
      const readerBridge = mediaBindingBridge(reader, draft.revisionId);
      const uncommitted = {
        kind: 'RESOLVED',
        observations: entries.map((entry) => ({ ...entry, kind: 'TYPE_MISMATCH' })),
      };
      expect(await readerBridge.resolveBatch({ entries })).toEqual(uncommitted);
      await writer.query('SAVEPOINT media_kind_guard');
      await expect(
        writer.query(
          `WITH text_membership AS (
             INSERT INTO "${plan.schemaName}".catalog_course_revision_lessons
              (course_revision_id, stable_lesson_id, title, lesson_order, content_provenance_id, media_source_kind)
             VALUES ($2, gen_random_uuid(), 'Wrong-kind control', 2, 'WrongKind', 'TEXT')
             RETURNING stable_lesson_id, content_provenance_id
           )
           INSERT INTO "${plan.schemaName}".media_source_associations
            (id, course_id, course_revision_id, stable_lesson_id, content_provenance_id,
             content_kind, content_ref, binding_version)
           SELECT gen_random_uuid(), $1, $2, stable_lesson_id, content_provenance_id, 'VIDEO', $3, 0
           FROM text_membership`,
          [draft.courseId, draft.revisionId, randomUUID()],
        ),
      ).rejects.toMatchObject({ code: '23503', constraint: 'fk_media_source_exact_lesson' });
      await writer.query('ROLLBACK TO SAVEPOINT media_kind_guard');
      await expect(
        insertTextAssociation(
          writer,
          plan,
          draft,
          { stableLessonId: randomUUID(), contentProvenanceId: 'Overflow control' },
          2,
          '9007199254740992',
        ),
      ).rejects.toMatchObject({ code: '23514', constraint: 'chk_media_source_binding_version' });
      await writer.rollbackTransaction();
      expect(await readerBridge.resolveBatch({ entries })).toEqual(uncommitted);
    } finally {
      await Promise.all([closeMediaQueryRunner(writer), closeMediaQueryRunner(reader)]);
    }
    expect(await readMediaAuthoringRowCounts(observer, plan.schemaName)).toEqual(before);
  });

  it('supplier returns batch UNAVAILABLE on lost authoritative read and has no null fallback', async () => {
    const owner = await createInstructor(app, observer, plan);
    const first = await postMediaAuthoring(
      app,
      owner,
      '/api/v1/courses',
      MEDIA_SOURCE_LESSONS,
    ).expect(201);
    const draft: InitialCourseResponse = first.body.data;
    const [video] = await readMediaBindingEntries(observer, plan, draft.currentInitialCandidateId);
    if (video === undefined) throw new Error('Expected a pending producer membership.');
    expect(
      TypeOrmMediaCatalogBindingFactory.createForLockedRevision({
        manager: observer.manager,
        courseRevisionId: draft.currentInitialCandidateId,
      }),
    ).toEqual({ kind: 'UNAVAILABLE' });
    const locker = observer.createQueryRunner();
    const reader = observer.createQueryRunner();
    try {
      await locker.startTransaction();
      await reader.startTransaction();
      expect(await databaseBackendPid(locker)).not.toBe(await databaseBackendPid(reader));
      await locker.query(
        `LOCK TABLE "${plan.schemaName}".media_source_associations IN ACCESS EXCLUSIVE MODE`,
      );
      await reader.query("SET LOCAL statement_timeout = '250ms'");
      const bridge = mediaBindingBridge(reader, draft.currentInitialCandidateId);
      const absent = { stableLessonId: video.stableLessonId, contentProvenanceId: null };
      expect(await bridge.resolveBatch({ entries: [] })).toEqual({
        kind: 'RESOLVED',
        observations: [],
      });
      expect(await bridge.resolveBatch({ entries: [absent] })).toEqual({
        kind: 'RESOLVED',
        observations: [{ ...absent, kind: 'ABSENT' }],
      });
      expect(await bridge.resolveBatch({ entries: [absent, video] })).toEqual({
        kind: 'UNAVAILABLE',
      });
      await expect(reader.query('SELECT 1')).rejects.toMatchObject({ code: '25P02' });
    } finally {
      await Promise.all([closeMediaQueryRunner(reader), closeMediaQueryRunner(locker)]);
    }
  });

  it('rejects effectively blank Markdown without writes and keeps whitespace in a mixed document', async () => {
    const owner = await createInstructor(app, observer, plan);
    const lessonWithMarkdown = (markdown: string): object => ({
      ...TEXT_SOURCE_LESSON,
      order: 0,
      mediaSource: { kind: 'NEW_TEXT', markdown },
    });
    const control = await postMediaAuthoring(app, owner, '/api/v1/courses', [
      lessonWithMarkdown('# Visible heading\n\n`  `'),
    ]).expect(201);
    const revision: InitialCourseResponse = control.body.data;
    expect(
      await observer.query(
        `SELECT text_document FROM "${plan.schemaName}".media_source_associations
         WHERE course_revision_id = $1`,
        [revision.currentInitialCandidateId],
      ),
    ).toEqual([
      {
        text_document: {
          blocks: [
            { kind: 'heading', level: 1, children: [{ kind: 'text', value: 'Visible heading' }] },
            { kind: 'paragraph', children: [{ kind: 'code', value: '  ' }] },
          ],
        },
      },
    ]);

    const before = await readMediaAuthoringRowCounts(observer, plan.schemaName);
    const refusals = [];
    for (const markdown of ['#    ', '-    ', '[   ](https://example.test)']) {
      const response = await postMediaAuthoring(app, owner, '/api/v1/courses', [
        lessonWithMarkdown(markdown),
      ]);
      refusals.push({ status: response.status, code: response.body.code });
    }
    const invalidRequest = { status: 400, code: 'REQUEST_INVALID' };
    expect({
      refusals,
      after: await readMediaAuthoringRowCounts(observer, plan.schemaName),
    }).toEqual({
      refusals: [invalidRequest, invalidRequest, invalidRequest],
      after: before,
    });
  });

  it.each([
    ['null block', { blocks: [null] }],
    [
      'blank paragraph',
      { blocks: [{ kind: 'paragraph', children: [{ kind: 'text', value: ' ' }] }] },
    ],
  ])('supplier and submit fail closed for malformed durable TEXT (%s)', async (_case, document) => {
    const owner = await createInstructor(app, observer, plan);
    const draft = await createUnattachedDraft(observer, plan, owner.userId);
    const entry = { stableLessonId: randomUUID(), contentProvenanceId: 'Invalid durable TEXT' };
    const runner = observer.createQueryRunner();
    let projection: MediaCatalogBindingBatchResult;
    try {
      await runner.startTransaction();
      await insertTextAssociation(runner, plan, draft, entry, 0, '0', document);
      await runner.query(
        `UPDATE "${plan.schemaName}".catalog_courses SET current_initial_candidate_id = $1 WHERE id = $2`,
        [draft.revisionId, draft.courseId],
      );
      projection = await mediaBindingBridge(runner, draft.revisionId).resolveBatch({
        entries: [entry],
      });
      await runner.commitTransaction();
    } finally {
      await closeMediaQueryRunner(runner);
    }

    const response = await postMediaAuthoring(
      app,
      owner,
      `/api/v1/courses/${draft.courseId}/revisions/${draft.revisionId}/submit`,
    );
    const [state] = await observer.query(
      `SELECT lifecycle, submitted_at FROM "${plan.schemaName}".catalog_course_revisions WHERE id = $1`,
      [draft.revisionId],
    );
    expect([
      { kind: 'RESOLVED', observations: [{ ...entry, kind: 'TYPE_MISMATCH' }] },
      { kind: 'UNAVAILABLE' },
    ]).toContainEqual(projection);
    expect({ status: response.status, code: response.body.code, state }).toEqual({
      status: 503,
      code: 'MEDIA_SOURCE_UNAVAILABLE',
      state: { lifecycle: 'DRAFT', submitted_at: null },
    });
  });

  it('lists a mixed draft only when its durable TEXT forms a bounded Markdown document', async () => {
    const owner = await createInstructor(app, observer, plan);
    const schema = `"${plan.schemaName}"`;
    const list = (draft: InitialCourseResponse): Test =>
      request(app.getHttpServer())
        .get(
          `/api/v1/courses/${draft.courseId}/revisions/${draft.currentInitialCandidateId}/media-sources`,
        )
        .set('Cookie', owner.cookie);
    const createDraft = async (markdown: string): Promise<InitialCourseResponse> => {
      const response = await postMediaAuthoring(app, owner, '/api/v1/courses', [
        ...MEDIA_SOURCE_LESSONS.slice(0, 2),
        { ...TEXT_SOURCE_LESSON, mediaSource: { kind: 'NEW_TEXT', markdown } },
        { title: 'Legacy lesson', order: 3, contentProvenanceId: null },
      ]).expect(201);
      return response.body.data;
    };
    const control = await createDraft('Valid text');
    const members = await readMediaMemberships(
      observer,
      plan.schemaName,
      control.currentInitialCandidateId,
    );
    expect(members).toHaveLength(4);
    const listed = await list(control).expect(200).expect('Cache-Control', 'no-store');
    expect(listed.body.data).toHaveLength(3);
    expect(listed.body.data).toEqual(
      expect.arrayContaining([
        {
          stableLessonId: members[0]?.stable_lesson_id,
          kind: 'VIDEO',
          state: 'NOT_READY',
          operationLocator: expect.stringMatching(/^[A-Za-z0-9_-]{1,128}$/u),
        },
        {
          stableLessonId: members[1]?.stable_lesson_id,
          kind: 'PDF',
          state: 'NOT_READY',
          operationLocator: expect.stringMatching(/^[A-Za-z0-9_-]{1,128}$/u),
        },
        { stableLessonId: members[2]?.stable_lesson_id, kind: 'TEXT', state: 'READY' },
      ]),
    );

    // Change only the inserted fixture rows; the normal immutable-update guard stays enabled.
    await observer.query(`
      CREATE FUNCTION ${schema}.store_readback_fixtures() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        CASE NEW.text_document #>> '{blocks,0,children,0,value}'
          WHEN 'Malformed TEXT fixture' THEN
            NEW.text_document := NEW.text_document || '{"fixtureMarker":"private-readback-marker"}'::jsonb;
          WHEN 'Oversized TEXT fixture' THEN
            NEW.text_document := jsonb_set(NEW.text_document, '{blocks,0,children,0,value}',
              to_jsonb(repeat('a', 16385)));
          ELSE NULL;
        END CASE;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER trg_store_readback_fixtures BEFORE INSERT ON ${schema}.media_source_associations
        FOR EACH ROW EXECUTE FUNCTION ${schema}.store_readback_fixtures()
    `);
    let malformed: InitialCourseResponse;
    let oversized: InitialCourseResponse;
    try {
      malformed = await createDraft('Malformed TEXT fixture');
      oversized = await createDraft('Oversized TEXT fixture');
    } finally {
      await observer.query(`
        DROP TRIGGER trg_store_readback_fixtures ON ${schema}.media_source_associations;
        DROP FUNCTION ${schema}.store_readback_fixtures()
      `);
    }

    const readStored = async (): Promise<unknown> =>
      observer.query(
        `SELECT source.course_revision_id, source.content_kind, source.text_document,
                to_jsonb(operation) AS operation
         FROM ${schema}.media_source_associations source
         LEFT JOIN ${schema}.media_file_operations operation ON operation.association_id = source.id
         WHERE source.course_revision_id IN ($1, $2, $3)
         ORDER BY source.course_revision_id, source.content_kind`,
        [
          control.currentInitialCandidateId,
          malformed.currentInitialCandidateId,
          oversized.currentInitialCandidateId,
        ],
      );
    const rowCounts = await readMediaAuthoringRowCounts(observer, plan.schemaName);
    const stored = await readStored();
    expect(stored).toHaveLength(9);
    expect(stored).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          course_revision_id: malformed.currentInitialCandidateId,
          content_kind: 'TEXT',
          text_document: expect.objectContaining({ fixtureMarker: 'private-readback-marker' }),
        }),
        expect.objectContaining({
          course_revision_id: oversized.currentInitialCandidateId,
          content_kind: 'TEXT',
          text_document: {
            blocks: [
              { kind: 'paragraph', children: [{ kind: 'text', value: 'a'.repeat(16_385) }] },
            ],
          },
        }),
      ]),
    );

    const refusals = [await list(malformed), await list(oversized)];
    expect(await readMediaAuthoringRowCounts(observer, plan.schemaName)).toEqual(rowCounts);
    expect(await readStored()).toEqual(stored);
    expect(refusals.map((response) => response.status)).toEqual([503, 503]);
    for (const response of refusals) {
      expect(response.headers['content-type']).toMatch(/^application\/problem\+json/u);
      expect(response.body).toMatchObject({ status: 503, code: 'MEDIA_SOURCE_UNAVAILABLE' });
      expect(response.body).not.toHaveProperty('data');
      expect(response.text).not.toMatch(/private-readback-marker|operationLocator|text_document/u);
    }
  });

  it('C1 rejects server-owned fields through the real validation boundary', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const response = await request(app.getHttpServer())
      .post('/api/v1/courses')
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({
        ...createCourseInput(),
        ownerId: randomBytes(16).toString('hex'),
      })
      .expect(400);

    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
  });

  it('C1 rejects duplicate lesson orders before creating a Course', async () => {
    const instructor = await createInstructor(app, observer, plan);
    await request(app.getHttpServer())
      .post('/api/v1/courses')
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({
        ...createCourseInput(),
        lessons: [
          { title: 'First lesson', order: 0 },
          { title: 'Duplicate order', order: 0 },
        ],
      })
      .expect(400);
  });

  it('C1 denies an authenticated actor without the instructor capability', async () => {
    const actor = await createAuthenticatedUser(app, observer, plan);
    const response = await request(app.getHttpServer())
      .post('/api/v1/courses')
      .set('Origin', ORIGIN)
      .set('Cookie', actor.cookie)
      .set('X-CSRF-Token', actor.csrfToken)
      .send(createCourseInput())
      .expect(403);

    expect(response.body.code).toBe('catalog_instructor_required');
  });

  it('C1 rejects absent or malformed snapshots without persisting a Course', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const invalidInputs: readonly object[] = [
      { title: 'Missing price', lessons: createCourseInput().lessons },
      { ...createCourseInput(), price: [] },
      { ...createCourseInput(), lessons: [null] },
      { ...createCourseInput(), lessons: [[]] },
      { ...createCourseInput(), price: { amount: 9007199254740992, currency: 'USD' } },
      {
        ...createCourseInput(),
        lessons: [{ title: 'Overflow order', order: 2147483648, contentProvenanceId: null }],
      },
    ];

    for (const input of invalidInputs) {
      await request(app.getHttpServer())
        .post('/api/v1/courses')
        .set('Origin', ORIGIN)
        .set('Cookie', instructor.cookie)
        .set('X-CSRF-Token', instructor.csrfToken)
        .send(input)
        .expect(400);
    }
    await expectCourseCountForOwner(observer, plan, instructor.userId, 0);
  });

  it('C1 rolls back the Course and revision when lesson persistence fails', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const trigger = 'catalog_force_lesson_failure';
    const functionName = 'catalog_force_lesson_failure_fn';
    await observer.query(
      `CREATE FUNCTION "${plan.schemaName}".${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN RAISE EXCEPTION 'forced catalog lesson persistence failure'; END;
       $$`,
    );
    await observer.query(
      `CREATE TRIGGER ${trigger} BEFORE INSERT ON "${plan.schemaName}".catalog_course_revision_lessons
       FOR EACH ROW EXECUTE FUNCTION "${plan.schemaName}".${functionName}()`,
    );

    try {
      await request(app.getHttpServer())
        .post('/api/v1/courses')
        .set('Origin', ORIGIN)
        .set('Cookie', instructor.cookie)
        .set('X-CSRF-Token', instructor.csrfToken)
        .send(createCourseInput())
        .expect(500);
      await expectCourseCountForOwner(observer, plan, instructor.userId, 0);
    } finally {
      await observer.query(
        `DROP TRIGGER IF EXISTS ${trigger} ON "${plan.schemaName}".catalog_course_revision_lessons`,
      );
      await observer.query(`DROP FUNCTION IF EXISTS "${plan.schemaName}".${functionName}()`);
    }
  });

  it('C1 preserves the maximum safe-integer price', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const response = await request(app.getHttpServer())
      .post('/api/v1/courses')
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({ ...createCourseInput(), price: { amount: 9007199254740991, currency: 'USD' } })
      .expect(201);
    const rows = await observer.query(
      `SELECT price_amount FROM "${plan.schemaName}".catalog_course_revisions WHERE id = $1`,
      [response.body.data.currentInitialCandidateId],
    );
    expect(rows).toEqual([{ price_amount: '9007199254740991' }]);
  });

  it('Database constraints reject duplicate lesson order on an unattached draft and cross-course candidate pointers', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const first = await createInitialCourse(app, instructor, 'First constrained candidate');
    const second = await createInitialCourse(app, instructor, 'Second constrained candidate');

    const draftCourse = await observer.query(
      `INSERT INTO "${plan.schemaName}".catalog_courses (owner_id) VALUES ($1) RETURNING id`,
      [instructor.userId],
    );
    const draftCourseId = draftCourse[0]?.id;
    if (typeof draftCourseId !== 'string') throw new Error('Expected an unattached draft course.');
    const draftRevision = await observer.query(
      `INSERT INTO "${plan.schemaName}".catalog_course_revisions
       (course_id, revision_number, initial_generation, kind, lifecycle, title, price_amount, price_currency)
       VALUES ($1, 1, 1, 'INITIAL', 'DRAFT', 'Unattached draft', 1000, 'USD')
       RETURNING id`,
      [draftCourseId],
    );
    const draftRevisionId = draftRevision[0]?.id;
    if (typeof draftRevisionId !== 'string')
      throw new Error('Expected an unattached draft revision.');
    await observer.query(
      `INSERT INTO "${plan.schemaName}".catalog_course_revision_lessons
       (course_revision_id, stable_lesson_id, title, lesson_order)
       VALUES ($1, gen_random_uuid(), 'Valid draft lesson', 0)`,
      [draftRevisionId],
    );
    await expect(
      observer.query(
        `INSERT INTO "${plan.schemaName}".catalog_course_revision_lessons
         (course_revision_id, stable_lesson_id, title, lesson_order)
         VALUES ($1, gen_random_uuid(), 'Duplicate lesson order', 0)`,
        [draftRevisionId],
      ),
    ).rejects.toThrow('uq_catalog_revision_lesson_order');
    await expect(
      observer.query(
        `UPDATE "${plan.schemaName}".catalog_courses
         SET current_initial_candidate_id = $1 WHERE id = $2`,
        [second.currentInitialCandidateId, first.courseId],
      ),
    ).rejects.toThrow();
  });

  it('Database seals an initial snapshot while allowing lifecycle-only progression', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const created = await createInitialCourse(app, instructor, 'Sealed initial candidate');

    await expect(
      observer.query(
        `INSERT INTO "${plan.schemaName}".catalog_course_revisions
         (course_id, revision_number, initial_generation, kind, lifecycle, title, price_amount, price_currency)
         VALUES ($1, 2, 2, 'INITIAL', 'DRAFT', 'Second active initial', 1000, 'USD')`,
        [created.courseId],
      ),
    ).rejects.toThrow();
    await expect(
      observer.query(
        `UPDATE "${plan.schemaName}".catalog_course_revisions SET title = 'Mutated title' WHERE id = $1`,
        [created.currentInitialCandidateId],
      ),
    ).rejects.toThrow();
    await expect(
      observer.query(
        `UPDATE "${plan.schemaName}".catalog_course_revision_lessons
         SET title = 'Mutated lesson' WHERE course_revision_id = $1`,
        [created.currentInitialCandidateId],
      ),
    ).rejects.toThrow();
    await expect(
      observer.query(
        `DELETE FROM "${plan.schemaName}".catalog_course_revision_lessons WHERE course_revision_id = $1`,
        [created.currentInitialCandidateId],
      ),
    ).rejects.toThrow();
    await expect(
      observer.query(
        `INSERT INTO "${plan.schemaName}".catalog_course_revision_lessons
         (course_revision_id, stable_lesson_id, title, lesson_order)
         VALUES ($1, gen_random_uuid(), 'Appended lesson', 99)`,
        [created.currentInitialCandidateId],
      ),
    ).rejects.toThrow();

    await observer.query(
      `UPDATE "${plan.schemaName}".catalog_course_revisions SET lifecycle = 'SUBMITTED' WHERE id = $1`,
      [created.currentInitialCandidateId],
    );
    const rows = await observer.query(
      `SELECT lifecycle, title FROM "${plan.schemaName}".catalog_course_revisions WHERE id = $1`,
      [created.currentInitialCandidateId],
    );
    expect(rows).toEqual([{ lifecycle: 'SUBMITTED', title: 'Sealed initial candidate' }]);
  });

  it('C2 supersedes the current initial candidate and atomically moves the pointer', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const created = await createInitialCourse(app, instructor, 'Original candidate');
    const replacement = await request(app.getHttpServer())
      .post(
        `/api/v1/courses/${created.courseId}/initial-candidates/${created.currentInitialCandidateId}/replace`,
      )
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({ ...createCourseInput(), title: 'Replacement candidate' })
      .expect(201);

    expect(replacement.body.data).toEqual(
      expect.objectContaining({
        courseId: created.courseId,
        ownerId: instructor.userId,
        currentInitialCandidateId: expect.any(String),
        currentPublishedRevisionId: null,
        courseVersion: created.courseVersion,
      }),
    );
    expect(replacement.body.data.currentInitialCandidateId).not.toBe(
      created.currentInitialCandidateId,
    );
    await expectReplacementSnapshot(
      observer,
      plan,
      created.courseId,
      created.currentInitialCandidateId,
      replacement.body.data.currentInitialCandidateId,
    );
    await expect(
      observer.query(
        `UPDATE "${plan.schemaName}".catalog_course_revision_lessons
         SET title = 'Mutated superseded lesson' WHERE course_revision_id = $1`,
        [created.currentInitialCandidateId],
      ),
    ).rejects.toThrow();
    await expect(
      observer.query(
        `DELETE FROM "${plan.schemaName}".catalog_course_revision_lessons WHERE course_revision_id = $1`,
        [created.currentInitialCandidateId],
      ),
    ).rejects.toThrow();
  });

  it('C2 accepts UUID-equivalent uppercase course and revision identifiers', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const created = await createInitialCourse(app, instructor, 'Uppercase identifier candidate');

    const replacement = await request(app.getHttpServer())
      .post(
        `/api/v1/courses/${created.courseId.toUpperCase()}/initial-candidates/${created.currentInitialCandidateId.toUpperCase()}/replace`,
      )
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({ ...createCourseInput(), title: 'Uppercase identifier replacement' })
      .expect(201);

    const replacementId = replacement.body.data.currentInitialCandidateId as string;
    await expectReplacementSnapshot(
      observer,
      plan,
      created.courseId,
      created.currentInitialCandidateId,
      replacementId,
      'Uppercase identifier candidate',
      'Uppercase identifier replacement',
    );
  });

  it('Database keeps a sealed snapshot immutable after pointer clear and restore in one transaction', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const created = await createInitialCourse(app, instructor, 'Pointer restoration candidate');
    const runner = observer.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    let transactionClosed = false;

    try {
      await runner.query(
        `UPDATE "${plan.schemaName}".catalog_courses
         SET current_initial_candidate_id = NULL WHERE id = $1`,
        [created.courseId],
      );
      await runner.query('SAVEPOINT attempted_sealed_lesson_append');
      await expect(
        runner.query(
          `INSERT INTO "${plan.schemaName}".catalog_course_revision_lessons
           (course_revision_id, stable_lesson_id, title, lesson_order)
           VALUES ($1, gen_random_uuid(), 'Illicit sealed lesson', 99)`,
          [created.currentInitialCandidateId],
        ),
      ).rejects.toThrow('catalog course revision lesson membership is immutable');
      await runner.query('ROLLBACK TO SAVEPOINT attempted_sealed_lesson_append');
      await runner.query(
        `UPDATE "${plan.schemaName}".catalog_courses
         SET current_initial_candidate_id = $1 WHERE id = $2`,
        [created.currentInitialCandidateId, created.courseId],
      );
      await runner.commitTransaction();
      transactionClosed = true;
    } finally {
      if (!transactionClosed) await runner.rollbackTransaction();
      await runner.release();
    }

    await expectCurrentCandidate(
      observer,
      plan,
      created.courseId,
      created.currentInitialCandidateId,
    );
    const lessons = await observer.query(
      `SELECT title, lesson_order FROM "${plan.schemaName}".catalog_course_revision_lessons
       WHERE course_revision_id = $1 ORDER BY lesson_order`,
      [created.currentInitialCandidateId],
    );
    expect(lessons).toEqual([{ title: 'First lesson', lesson_order: 0 }]);
  });

  it('Database serializes lesson appends and snapshot sealing across separate transactions', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const sealFirst = await createUnattachedDraft(observer, plan, instructor.userId);
    const firstSealer = observer.createQueryRunner();
    const firstAppender = observer.createQueryRunner();
    await firstSealer.connect();
    await firstAppender.connect();
    await firstSealer.startTransaction();
    await firstAppender.startTransaction();
    let firstSealerClosed = false;
    let firstAppenderClosed = false;
    let appendAfterSeal: Promise<unknown> | undefined;

    try {
      const sealerPid = await databaseBackendPid(firstSealer);
      await firstSealer.query(
        `UPDATE "${plan.schemaName}".catalog_courses
         SET current_initial_candidate_id = $1 WHERE id = $2`,
        [sealFirst.revisionId, sealFirst.courseId],
      );
      appendAfterSeal = firstAppender.query(
        `INSERT INTO "${plan.schemaName}".catalog_course_revision_lessons
         (course_revision_id, stable_lesson_id, title, lesson_order)
         VALUES ($1, gen_random_uuid(), 'Must wait for seal', 0)`,
        [sealFirst.revisionId],
      );
      await waitForObservedCatalogLocks(observer, sealerPid, 1);
      await firstSealer.commitTransaction();
      firstSealerClosed = true;
      await expect(appendAfterSeal).rejects.toThrow(
        'catalog course revision lesson membership is immutable',
      );
      await firstAppender.rollbackTransaction();
      firstAppenderClosed = true;
    } finally {
      if (!firstSealerClosed) await firstSealer.rollbackTransaction();
      if (!firstAppenderClosed) await firstAppender.rollbackTransaction();
      await Promise.allSettled([appendAfterSeal].filter(isUnknownPromise));
      await firstAppender.release();
      await firstSealer.release();
    }

    await expectCurrentCandidate(observer, plan, sealFirst.courseId, sealFirst.revisionId);
    const postSealLessons = await observer.query(
      `SELECT lesson_order FROM "${plan.schemaName}".catalog_course_revision_lessons
       WHERE course_revision_id = $1`,
      [sealFirst.revisionId],
    );
    expect(postSealLessons).toEqual([]);

    const appendFirst = await createUnattachedDraft(observer, plan, instructor.userId);
    const secondAppender = observer.createQueryRunner();
    const secondSealer = observer.createQueryRunner();
    await secondAppender.connect();
    await secondSealer.connect();
    await secondAppender.startTransaction();
    await secondSealer.startTransaction();
    let secondAppenderClosed = false;
    let secondSealerClosed = false;
    let sealAfterAppend: Promise<unknown> | undefined;

    try {
      const appenderPid = await databaseBackendPid(secondAppender);
      await secondAppender.query(
        `INSERT INTO "${plan.schemaName}".catalog_course_revision_lessons
         (course_revision_id, stable_lesson_id, title, lesson_order)
         VALUES ($1, gen_random_uuid(), 'Valid before seal', 0)`,
        [appendFirst.revisionId],
      );
      sealAfterAppend = secondSealer.query(
        `UPDATE "${plan.schemaName}".catalog_courses
         SET current_initial_candidate_id = $1 WHERE id = $2`,
        [appendFirst.revisionId, appendFirst.courseId],
      );
      await waitForObservedCatalogLocks(observer, appenderPid, 1);
      await secondAppender.commitTransaction();
      secondAppenderClosed = true;
      await sealAfterAppend;
      await secondSealer.commitTransaction();
      secondSealerClosed = true;
    } finally {
      if (!secondAppenderClosed) await secondAppender.rollbackTransaction();
      if (!secondSealerClosed) await secondSealer.rollbackTransaction();
      await Promise.allSettled([sealAfterAppend].filter(isUnknownPromise));
      await secondSealer.release();
      await secondAppender.release();
    }

    await expectCurrentCandidate(observer, plan, appendFirst.courseId, appendFirst.revisionId);
    const preSealLessons = await observer.query(
      `SELECT title, lesson_order FROM "${plan.schemaName}".catalog_course_revision_lessons
       WHERE course_revision_id = $1`,
      [appendFirst.revisionId],
    );
    expect(preSealLessons).toEqual([{ title: 'Valid before seal', lesson_order: 0 }]);
  });

  it('C2 forbids a non-owner and leaves the initial pointer untouched', async () => {
    const owner = await createInstructor(app, observer, plan);
    const otherInstructor = await createInstructor(app, observer, plan);
    const created = await createInitialCourse(app, owner, 'Owner candidate');

    const response = await replaceInitialCandidate(
      app,
      otherInstructor,
      created,
      'Forbidden replacement',
    );
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('catalog_not_owner');
    await expectCurrentCandidate(
      observer,
      plan,
      created.courseId,
      created.currentInitialCandidateId,
    );
    await expectRevisionCount(observer, plan, created.courseId, 1);
  });

  it('C2 rejects stale, non-draft, published, and malformed targets without changing state', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const created = await createInitialCourse(app, instructor, 'First candidate');
    const firstReplacement = await replaceInitialCandidate(
      app,
      instructor,
      created,
      'Second candidate',
    );
    expect(firstReplacement.status).toBe(201);
    const currentId = firstReplacement.body.data.currentInitialCandidateId as string;

    const stale = await replaceInitialCandidate(app, instructor, created, 'Stale replacement');
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('INITIAL_CANDIDATE_SUPERSEDED');
    await expectCurrentCandidate(observer, plan, created.courseId, currentId);

    await observer.query(
      `UPDATE "${plan.schemaName}".catalog_course_revisions SET lifecycle = 'SUBMITTED' WHERE id = $1`,
      [currentId],
    );
    const nonDraft = await replaceInitialCandidate(
      app,
      instructor,
      { ...created, currentInitialCandidateId: currentId },
      'Non-draft replacement',
    );
    expect(nonDraft.status).toBe(409);
    await expectCurrentCandidate(observer, plan, created.courseId, currentId);

    await observer.query(
      `UPDATE "${plan.schemaName}".catalog_course_revisions SET lifecycle = 'DRAFT' WHERE id = $1`,
      [currentId],
    );
    await observer.query(
      `UPDATE "${plan.schemaName}".catalog_courses SET current_published_revision_id = $1 WHERE id = $2`,
      [currentId, created.courseId],
    );
    const published = await replaceInitialCandidate(
      app,
      instructor,
      { ...created, currentInitialCandidateId: currentId },
      'Published replacement',
    );
    expect(published.status).toBe(409);
    await expectCurrentCandidate(observer, plan, created.courseId, currentId);

    const malformed = await request(app.getHttpServer())
      .post('/api/v1/courses/not-a-uuid/initial-candidates/still-not-a-uuid/replace')
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send(createCourseInput())
      .expect(400);
    expect(malformed.headers['content-type']).toMatch(/^application\/problem\+json/);
    await expectRevisionCount(observer, plan, created.courseId, 2);
  });

  it('C2 serializes two independently issued replacements behind an observed PostgreSQL row lock', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const created = await createInitialCourse(app, instructor, 'Contended candidate');
    const secondApplication = await createCatalogApplication();
    const locker = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await locker.initialize();
    const runner = locker.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    const lockerBackendPid = await databaseBackendPid(runner);
    let transactionClosed = false;
    let first: Promise<Response> | undefined;
    let second: Promise<Response> | undefined;

    try {
      await runner.query(
        `SELECT id FROM "${plan.schemaName}".catalog_courses WHERE id = $1 FOR UPDATE`,
        [created.courseId],
      );
      first = dispatchReplacement(app, instructor, created, 'Concurrent first');
      await waitForObservedCatalogLocks(observer, lockerBackendPid, 1);
      second = dispatchReplacement(secondApplication, instructor, created, 'Concurrent second');
      await waitForObservedCatalogLocks(observer, lockerBackendPid, 2);
      await runner.commitTransaction();
      transactionClosed = true;

      const responses = await Promise.all([first, second]);
      expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
      const winner = responses.find((response) => response.status === 201);
      if (winner === undefined) throw new Error('Expected exactly one replacement winner.');
      await expectReplacementSnapshot(
        observer,
        plan,
        created.courseId,
        created.currentInitialCandidateId,
        winner.body.data.currentInitialCandidateId as string,
        'Contended candidate',
        expect.any(String),
      );
    } finally {
      if (!transactionClosed) await runner.rollbackTransaction();
      await runner.release();
      await locker.destroy();
      await Promise.allSettled([first, second].filter(isResponsePromise));
      await secondApplication.close();
    }
  });
});

async function createInstructor(
  application: INestApplication,
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
): Promise<AuthenticatedActor> {
  const actor = await createAuthenticatedUser(application, source, currentPlan);
  await source.query(
    `INSERT INTO "${currentPlan.schemaName}".identity_access_capabilities (user_id, capability, active)
     VALUES ($1, 'instructor', true)`,
    [actor.userId],
  );
  return { ...actor, csrfToken: await activeCsrf(application, actor.cookie) };
}

async function createCatalogApplication(): Promise<INestApplication> {
  const application = await NestFactory.create(AppModule, { abortOnError: false, logger: false });
  configureApplication(application);
  await application.init();
  return application;
}

async function createAuthenticatedUser(
  application: INestApplication,
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
): Promise<AuthenticatedActor> {
  const email = `catalog-${randomBytes(8).toString('hex')}@example.test`;
  const registration = await bootstrap(application);
  await request(application.getHttpServer())
    .post('/api/v1/auth/register')
    .set('Origin', ORIGIN)
    .set('Cookie', registration.cookie)
    .set('X-CSRF-Token', registration.csrfToken)
    .send({ email, password: PASSWORD })
    .expect(201);

  const loginBootstrap = await bootstrap(application);
  const login = await request(application.getHttpServer())
    .post('/api/v1/auth/login')
    .set('Origin', ORIGIN)
    .set('Cookie', loginBootstrap.cookie)
    .set('X-CSRF-Token', loginBootstrap.csrfToken)
    .send({ email, password: PASSWORD })
    .expect(200);
  const cookie = readCookie(login);
  const row = await source.query(
    `SELECT id FROM "${currentPlan.schemaName}".identity_users WHERE normalized_email = $1`,
    [email],
  );
  const userId = row[0]?.id;
  if (typeof userId !== 'string') throw new Error('Expected registered instructor user.');
  return { cookie, csrfToken: await activeCsrf(application, cookie), userId };
}

async function readMediaBindingEntries(
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
  revisionId: string,
): Promise<readonly MediaCatalogBindingBatchEntry[]> {
  const members = await readMediaMemberships(source, currentPlan.schemaName, revisionId);
  return members.map((member) => {
    if (member.content_provenance_id === null) {
      throw new Error('Expected a literal non-null provenance in the fixture membership.');
    }
    return {
      stableLessonId: member.stable_lesson_id,
      contentProvenanceId: member.content_provenance_id,
    };
  });
}

function mediaBindingBridge(runner: QueryRunner, revisionId: string): MediaCatalogBindingBridge {
  const result = TypeOrmMediaCatalogBindingFactory.createForLockedRevision({
    manager: runner.manager,
    courseRevisionId: revisionId,
  });
  if (result.kind !== 'CONSTRUCTED') throw new Error('Expected transaction-scoped Media supplier.');
  return result.bridge;
}

async function closeMediaQueryRunner(runner: QueryRunner): Promise<void> {
  try {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
  } finally {
    await runner.release();
  }
}

async function insertTextAssociation(
  runner: QueryRunner,
  currentPlan: IsolatedPostgresPlan,
  draft: UnattachedDraft,
  entry: MediaCatalogBindingBatchEntry,
  order: number,
  version: string,
  textDocument: unknown = {
    blocks: [{ kind: 'paragraph', children: [{ kind: 'text', value: 'Fixture' }] }],
  },
): Promise<string> {
  await runner.query(
    `INSERT INTO "${currentPlan.schemaName}".catalog_course_revision_lessons
     (course_revision_id, stable_lesson_id, title, lesson_order, content_provenance_id, media_source_kind)
     VALUES ($1, $2, 'Controlled TEXT', $3, $4, 'TEXT')`,
    [draft.revisionId, entry.stableLessonId, order, entry.contentProvenanceId],
  );
  const contentRef = randomUUID();
  await runner.query(
    `INSERT INTO "${currentPlan.schemaName}".media_source_associations
     (id, course_id, course_revision_id, stable_lesson_id, content_provenance_id, content_kind,
      content_ref, binding_version, text_document)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, 'TEXT', $5, $6, $7)`,
    [
      draft.courseId,
      draft.revisionId,
      entry.stableLessonId,
      entry.contentProvenanceId,
      contentRef,
      version,
      textDocument,
    ],
  );
  return contentRef;
}

function postMediaAuthoring(
  application: INestApplication,
  instructor: AuthenticatedActor,
  path: string,
  lessons?: readonly object[],
): Test {
  return request(application.getHttpServer())
    .post(path)
    .set('Origin', ORIGIN)
    .set('Cookie', instructor.cookie)
    .set('X-CSRF-Token', instructor.csrfToken)
    .send(lessons === undefined ? {} : { ...createCourseInput(), lessons });
}

function createCourseInput(): CourseInput {
  return {
    title: 'First immutable course',
    description: null,
    price: { amount: 0, currency: 'USD' },
    lessons: [{ title: 'First lesson', order: 0, contentProvenanceId: null }],
  };
}

async function createInitialCourse(
  application: INestApplication,
  instructor: AuthenticatedActor,
  title: string,
): Promise<InitialCourseResponse> {
  const response = await request(application.getHttpServer())
    .post('/api/v1/courses')
    .set('Origin', ORIGIN)
    .set('Cookie', instructor.cookie)
    .set('X-CSRF-Token', instructor.csrfToken)
    .send({ ...createCourseInput(), title })
    .expect(201);
  const data = response.body?.data;
  if (
    typeof data?.courseId !== 'string' ||
    typeof data?.courseVersion !== 'number' ||
    typeof data?.currentInitialCandidateId !== 'string'
  ) {
    throw new Error('Expected initial Catalog response identifiers.');
  }
  return data;
}

async function createUnattachedDraft(
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
  ownerId: string,
): Promise<UnattachedDraft> {
  const course = await source.query(
    `INSERT INTO "${currentPlan.schemaName}".catalog_courses (owner_id) VALUES ($1) RETURNING id`,
    [ownerId],
  );
  const courseId = course[0]?.id;
  if (typeof courseId !== 'string') throw new Error('Expected an unattached draft course.');
  const revision = await source.query(
    `INSERT INTO "${currentPlan.schemaName}".catalog_course_revisions
     (course_id, revision_number, initial_generation, kind, lifecycle, title, price_amount, price_currency)
     VALUES ($1, 1, 1, 'INITIAL', 'DRAFT', 'Unattached draft', 1000, 'USD')
     RETURNING id`,
    [courseId],
  );
  const revisionId = revision[0]?.id;
  if (typeof revisionId !== 'string') throw new Error('Expected an unattached draft revision.');
  return { courseId, revisionId };
}

async function replaceInitialCandidate(
  application: INestApplication,
  instructor: AuthenticatedActor,
  course: InitialCourseResponse,
  title: string,
): Promise<Response> {
  return request(application.getHttpServer())
    .post(
      `/api/v1/courses/${course.courseId}/initial-candidates/${course.currentInitialCandidateId}/replace`,
    )
    .set('Origin', ORIGIN)
    .set('Cookie', instructor.cookie)
    .set('X-CSRF-Token', instructor.csrfToken)
    .send({ ...createCourseInput(), title });
}

function dispatchReplacement(
  application: INestApplication,
  instructor: AuthenticatedActor,
  course: InitialCourseResponse,
  title: string,
): Promise<Response> {
  return replaceInitialCandidate(application, instructor, course, title);
}

async function expectCourseCountForOwner(
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
  ownerId: string,
  expected: number,
): Promise<void> {
  const rows = await source.query(
    `SELECT COUNT(*)::integer AS count FROM "${currentPlan.schemaName}".catalog_courses WHERE owner_id = $1`,
    [ownerId],
  );
  expect(rows).toEqual([{ count: expected }]);
}

async function expectCurrentCandidate(
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
  courseId: string,
  candidateId: string,
): Promise<void> {
  const rows = await source.query(
    `SELECT current_initial_candidate_id FROM "${currentPlan.schemaName}".catalog_courses WHERE id = $1`,
    [courseId],
  );
  expect(rows).toEqual([{ current_initial_candidate_id: candidateId }]);
}

async function expectRevisionCount(
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
  courseId: string,
  expected: number,
): Promise<void> {
  const rows = await source.query(
    `SELECT COUNT(*)::integer AS count FROM "${currentPlan.schemaName}".catalog_course_revisions WHERE course_id = $1`,
    [courseId],
  );
  expect(rows).toEqual([{ count: expected }]);
}

async function databaseBackendPid(runner: QueryRunner): Promise<number> {
  const rows = await runner.query('SELECT pg_backend_pid() AS pid');
  const pid = rows[0]?.pid;
  if (typeof pid !== 'number') throw new Error('Expected PostgreSQL backend PID.');
  return pid;
}

async function waitForObservedCatalogLocks(
  source: DataSource,
  lockerBackendPid: number,
  requiredWaiters: number,
): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const rows = await source.query(
      `SELECT pid, EXISTS (
         SELECT 1 FROM unnest(pg_blocking_pids(pid)) AS blocking_pid
         WHERE blocking_pid = $1
       ) AS blocked_by_locker
       FROM pg_stat_activity
       WHERE datname = current_database()
         AND wait_event_type = 'Lock'
          AND pid <> $1`,
      [lockerBackendPid],
    );
    if (
      rows.length >= requiredWaiters &&
      rows.some((row: CatalogLockActivityRow) => row.blocked_by_locker === true)
    ) {
      return;
    }
    await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  throw new Error(`Expected ${requiredWaiters} observed PostgreSQL lock waiters.`);
}

function isResponsePromise(value: Promise<Response> | undefined): value is Promise<Response> {
  return value !== undefined;
}

function isUnknownPromise(value: Promise<unknown> | undefined): value is Promise<unknown> {
  return value !== undefined;
}

async function expectInitialSnapshot(
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
  data: InitialCourseResponse,
  ownerId: string,
  title: string,
): Promise<void> {
  const course = await source.query(
    `SELECT owner_id, current_initial_candidate_id, current_published_revision_id, course_version
     FROM "${currentPlan.schemaName}".catalog_courses WHERE id = $1`,
    [data.courseId],
  );
  expect(course).toEqual([
    expect.objectContaining({
      owner_id: ownerId,
      current_initial_candidate_id: data.currentInitialCandidateId,
      current_published_revision_id: null,
    }),
  ]);
  const revisions = await source.query(
    `SELECT id, revision_number, initial_generation, kind, lifecycle, title
     FROM "${currentPlan.schemaName}".catalog_course_revisions WHERE course_id = $1`,
    [data.courseId],
  );
  expect(revisions).toEqual([
    expect.objectContaining({
      id: data.currentInitialCandidateId,
      revision_number: 1,
      initial_generation: 1,
      kind: 'INITIAL',
      lifecycle: 'DRAFT',
      title,
    }),
  ]);
  const lessons = await source.query(
    `SELECT title, lesson_order, content_provenance_id
     FROM "${currentPlan.schemaName}".catalog_course_revision_lessons WHERE course_revision_id = $1`,
    [data.currentInitialCandidateId],
  );
  expect(lessons).toEqual([
    expect.objectContaining({
      title: 'First lesson',
      lesson_order: 0,
      content_provenance_id: null,
    }),
  ]);
}

async function expectReplacementSnapshot(
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
  courseId: string,
  previousId: string,
  nextId: string,
  previousTitle: unknown = 'Original candidate',
  nextTitle: unknown = 'Replacement candidate',
): Promise<void> {
  const course = await source.query(
    `SELECT current_initial_candidate_id, current_published_revision_id FROM "${currentPlan.schemaName}".catalog_courses WHERE id = $1`,
    [courseId],
  );
  expect(course).toEqual([
    expect.objectContaining({
      current_initial_candidate_id: nextId,
      current_published_revision_id: null,
    }),
  ]);
  const revisions = await source.query(
    `SELECT id, revision_number, initial_generation, lifecycle, title
     FROM "${currentPlan.schemaName}".catalog_course_revisions WHERE course_id = $1 ORDER BY revision_number`,
    [courseId],
  );
  expect(revisions).toEqual([
    expect.objectContaining({
      id: previousId,
      revision_number: 1,
      initial_generation: 1,
      lifecycle: 'SUPERSEDED',
      title: previousTitle,
    }),
    expect.objectContaining({
      id: nextId,
      revision_number: 2,
      initial_generation: 2,
      lifecycle: 'DRAFT',
      title: nextTitle,
    }),
  ]);
}

async function bootstrap(
  application: INestApplication,
): Promise<{ cookie: string; csrfToken: string }> {
  const response = await request(application.getHttpServer()).get('/api/v1/auth/csrf').expect(200);
  return { cookie: readCookie(response), csrfToken: readCsrf(response) };
}

async function activeCsrf(application: INestApplication, cookie: string): Promise<string> {
  const response = await request(application.getHttpServer())
    .get('/api/v1/auth/csrf')
    .set('Cookie', cookie)
    .expect(200);
  return readCsrf(response);
}

function readCookie(response: Response): string {
  const first = response.headers['set-cookie']?.[0];
  if (typeof first !== 'string') throw new Error('Expected session cookie.');
  return first.split(';')[0] ?? '';
}

function readCsrf(response: Response): string {
  const csrfToken = response.body?.data?.csrfToken;
  if (typeof csrfToken !== 'string') throw new Error('Expected CSRF token.');
  return csrfToken;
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

function loopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close(() => rejectPort(new Error('Expected loopback address.')));
        return;
      }
      server.close((error) =>
        error === undefined ? resolvePort(address.port) : rejectPort(error),
      );
    });
  });
}
