import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';

import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import request, { Response } from 'supertest';
import { DataSource, QueryRunner } from 'typeorm';

import { AppModule } from '../../src/app.module';
import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import { configureApplication } from '../../src/main';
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
