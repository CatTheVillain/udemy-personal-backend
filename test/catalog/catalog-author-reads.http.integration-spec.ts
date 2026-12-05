import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';

import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import request, { Response, Test } from 'supertest';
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

interface CourseIdentifier {
  readonly courseId: string;
}

interface CourseListRow extends CourseIdentifier {
  readonly ownerId: string;
}

interface InitialCourse extends CourseIdentifier {
  readonly currentInitialCandidateId: string;
}

interface PublishedCourse extends CourseIdentifier {
  readonly currentPublishedRevisionId: string;
  readonly courseVersion: number;
}

interface UnlistInput {
  readonly action: 'UNLIST';
  readonly expectedCourseVersion: number;
}

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

type QueryRunnerMode = 'master' | 'slave';
type QueryRunnerQueryArguments = readonly [string, unknown[]?, boolean?];
type QueryRunnerQuery = (...args: QueryRunnerQueryArguments) => Promise<unknown>;
type QueryRunnerFactory = (mode?: QueryRunnerMode) => QueryRunner;

interface ControlledDataSource {
  createQueryRunner: QueryRunnerFactory;
}

interface ControlledQueryRunner {
  query: QueryRunnerQuery;
}

describe('Catalog author reads HTTP', () => {
  let app: INestApplication;
  let observer: DataSource;
  let plan: IsolatedPostgresPlan;
  let cleanup: (() => Promise<void>) | undefined;
  let instructorA: AuthenticatedActor;
  let instructorB: AuthenticatedActor;
  let instructorC: AuthenticatedActor;
  let moderator: AuthenticatedActor;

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
    app = await NestFactory.create(AppModule, { abortOnError: false, logger: false });
    configureApplication(app);
    await app.init();
    instructorA = await createInstructor(app, observer, plan);
    instructorB = await createInstructor(app, observer, plan);
    instructorC = await createInstructor(app, observer, plan);
    moderator = await createAuthenticatedUser(app, observer, plan);
    await observer.query(
      `INSERT INTO "${plan.schemaName}".identity_access_capabilities (user_id, capability, active)
       VALUES ($1, 'content_moderator', true)`,
      [moderator.userId],
    );
  });

  afterAll(async () => {
    const results = await Promise.allSettled([
      app?.close() ?? Promise.resolve(),
      observer?.isInitialized ? observer.destroy() : Promise.resolve(),
      cleanup?.() ?? Promise.resolve(),
    ]);
    const failed = results.find((result) => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  });

  it('lists only the authenticated instructor’s six-field course projection and differentiates errors', async () => {
    const instructor = instructorA;
    const created = await request(app.getHttpServer())
      .post('/api/v1/courses')
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({
        title: 'Owner-only draft',
        description: null,
        price: { amount: 0, currency: 'USD' },
        lessons: [{ title: 'Owner lesson', order: 0, contentProvenanceId: null }],
      })
      .expect(201);

    const list = await request(app.getHttpServer())
      .get('/api/v1/courses?page=1&limit=20')
      .set('Cookie', instructor.cookie)
      .expect(200);
    expect(list.body).toEqual({
      data: [
        {
          courseId: created.body.data.courseId,
          ownerId: instructor.userId,
          currentInitialCandidateId: created.body.data.currentInitialCandidateId,
          currentPublishedRevisionId: null,
          courseVersion: 0,
          updatedAt: expect.any(String),
        },
      ],
      meta: expect.objectContaining({ currentPage: 1, itemsPerPage: 20, totalItems: 1 }),
      links: expect.objectContaining({ current: '/api/v1/courses?page=1&limit=20' }),
    });

    await request(app.getHttpServer())
      .get('/api/v1/courses?page=0')
      .set('Cookie', instructor.cookie)
      .expect(400)
      .expect((response) => expect(response.body.code).toBe('validation_error'));
    await request(app.getHttpServer())
      .get('/api/v1/courses')
      .expect(401)
      .expect((response) => expect(response.body.code).toBe('authentication_required'));
    await request(app.getHttpServer())
      .get('/api/v1/courses')
      .set('Cookie', moderator.cookie)
      .expect(403)
      .expect((response) => expect(response.body.code).toBe('catalog_instructor_required'));
  });

  it('keeps course detail private: own projection succeeds, foreign and missing are distinct', async () => {
    const owner = instructorB;
    const other = instructorA;
    const owned = await createInitialCourse(app, owner, 'Private owner course');
    const foreign = await createInitialCourse(app, other, 'Foreign course must not leak');

    const own = await request(app.getHttpServer())
      .get(`/api/v1/courses/${owned.courseId}`)
      .set('Cookie', owner.cookie)
      .expect(200);
    expect(own.body.data).toEqual({
      courseId: owned.courseId,
      ownerId: owner.userId,
      currentInitialCandidateId: owned.currentInitialCandidateId,
      currentPublishedRevisionId: null,
      courseVersion: 0,
      updatedAt: expect.any(String),
    });
    expect(Object.keys(own.body.data).sort()).toEqual([
      'courseId',
      'courseVersion',
      'currentInitialCandidateId',
      'currentPublishedRevisionId',
      'ownerId',
      'updatedAt',
    ]);

    const denied = await request(app.getHttpServer())
      .get(`/api/v1/courses/${foreign.courseId}`)
      .set('Cookie', owner.cookie)
      .expect(403);
    expect(denied.body.code).toBe('catalog_not_owner');
    expect(JSON.stringify(denied.body)).not.toContain('Foreign course must not leak');

    await request(app.getHttpServer())
      .get('/api/v1/courses/00000000-0000-4000-8000-000000000001')
      .set('Cookie', owner.cookie)
      .expect(404)
      .expect((response) => expect(response.body.code).toBe('course_not_found'));
    await request(app.getHttpServer())
      .get('/api/v1/courses/not-a-uuid')
      .set('Cookie', owner.cookie)
      .expect(400)
      .expect((response) => expect(response.body.code).toBe('validation_error'));
  });

  it('rejects noncanonical list query values at the HTTP boundary', async () => {
    const instructor = instructorA;
    const invalidQueries = [
      'page=1&page=2',
      'limit=51',
      'limit=01',
      'search=',
      'state=PUBLISHED',
      'sort=updatedAt:ASC',
      'select=ownerId',
      'unknown=value',
    ];
    for (const query of invalidQueries) {
      const response = await request(app.getHttpServer())
        .get(`/api/v1/courses?${query}`)
        .set('Cookie', instructor.cookie)
        .expect(400);
      expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
      expect(response.body.code).toBe('validation_error');
    }
  });

  it('uses the private canonical link shape for empty and past-last pages', async () => {
    const emptyOwner = instructorC;
    const populatedOwner = instructorB;
    await createInitialCourse(app, populatedOwner, 'Only private row');

    const empty = await request(app.getHttpServer())
      .get('/api/v1/courses?page=1&limit=20')
      .set('Cookie', emptyOwner.cookie)
      .expect(200);
    expect(empty.body).toEqual({
      data: [],
      meta: { currentPage: 1, itemsPerPage: 20, totalItems: 0, totalPages: 0 },
      links: { current: '/api/v1/courses?page=1&limit=20' },
    });

    const pastLast = await request(app.getHttpServer())
      .get('/api/v1/courses?page=4&limit=20&search=Only+private+row')
      .set('Cookie', populatedOwner.cookie)
      .expect(200);
    expect(pastLast.body).toEqual({
      data: [],
      meta: { currentPage: 4, itemsPerPage: 20, totalItems: 1, totalPages: 1 },
      links: {
        current: '/api/v1/courses?page=4&limit=20&search=Only+private+row',
        first: '/api/v1/courses?page=1&limit=20&search=Only+private+row',
        last: '/api/v1/courses?page=1&limit=20&search=Only+private+row',
        previous: '/api/v1/courses?page=1&limit=20&search=Only+private+row',
      },
    });
  });

  it('denies a still-authenticated session after current instructor capability revocation', async () => {
    await observer.query(
      `UPDATE "${plan.schemaName}".identity_access_capabilities
       SET active = false
       WHERE user_id = $1 AND capability = 'instructor'`,
      [instructorC.userId],
    );
    try {
      const response = await request(app.getHttpServer())
        .get('/api/v1/courses')
        .set('Cookie', instructorC.cookie)
        .expect(403);
      expect(response.body.code).toBe('catalog_instructor_required');
    } finally {
      await observer.query(
        `UPDATE "${plan.schemaName}".identity_access_capabilities
         SET active = true
         WHERE user_id = $1 AND capability = 'instructor'`,
        [instructorC.userId],
      );
    }
  });

  it('filters the current private revision title and lifecycle literally without expanding the projection', async () => {
    const created = await createInitialCourse(app, instructorA, 'Résumé ! 100%_ private title');
    const query = new URLSearchParams({
      page: '1',
      limit: '20',
      search: 'rÉsUmÉ ! 100%_ PRIVATE',
      state: 'DRAFT',
      sort: 'updatedAt:DESC',
      select:
        'courseId,currentInitialCandidateId,currentPublishedRevisionId,courseVersion,updatedAt',
    });
    const response = await request(app.getHttpServer())
      .get(`/api/v1/courses?${query.toString()}`)
      .set('Cookie', instructorA.cookie)
      .expect(200);
    expect(response.body.meta.totalItems).toBe(1);
    expect(response.body.data).toEqual([
      {
        courseId: created.courseId,
        ownerId: instructorA.userId,
        currentInitialCandidateId: created.currentInitialCandidateId,
        currentPublishedRevisionId: null,
        courseVersion: 0,
        updatedAt: expect.any(String),
      },
    ]);
    expect(JSON.stringify(response.body.data)).not.toContain('Résumé');
  });

  it('orders tied private updates by descending id and never counts another owner', async () => {
    const first = await createInitialCourse(app, instructorA, 'Tie private first');
    const second = await createInitialCourse(app, instructorA, 'Tie private second');
    await createInitialCourse(app, instructorB, 'Other owner tie row');
    await observer.query(
      `UPDATE "${plan.schemaName}".catalog_courses SET updated_at = $1 WHERE id = ANY($2::uuid[])`,
      ['2026-12-05T00:00:00.000Z', [first.courseId, second.courseId]],
    );
    const response = await request(app.getHttpServer())
      .get('/api/v1/courses?page=1&limit=50')
      .set('Cookie', instructorA.cookie)
      .expect(200);
    const ids = response.body.data.map((course: CourseIdentifier) => course.courseId);
    expect(ids).toEqual(expect.arrayContaining([first.courseId, second.courseId]));
    expect(
      response.body.data.every((course: CourseListRow) => course.ownerId === instructorA.userId),
    ).toBe(true);
    const ownerCountRows = await observer.query(
      `SELECT count(*)::integer AS count FROM "${plan.schemaName}".catalog_courses WHERE owner_id = $1`,
      [instructorA.userId],
    );
    expect(response.body.meta.totalItems).toBe(ownerCountRows[0]?.count);
    expect(ids.filter((id: string) => id === first.courseId || id === second.courseId)).toEqual(
      [first.courseId, second.courseId].sort().reverse(),
    );
  });

  it('uses only the current pointed revision for search and lifecycle filters', async () => {
    const original = await createInitialCourse(app, instructorA, 'Historical private title');
    const replacement = await replaceInitialCourse(
      app,
      instructorA,
      original,
      'Current private title',
    );
    const current = await request(app.getHttpServer())
      .get('/api/v1/courses?search=Current+private+title')
      .set('Cookie', instructorA.cookie)
      .expect(200);
    expect(current.body.data.map((course: CourseIdentifier) => course.courseId)).toContain(
      original.courseId,
    );
    const historical = await request(app.getHttpServer())
      .get('/api/v1/courses?search=Historical+private+title')
      .set('Cookie', instructorA.cookie)
      .expect(200);
    expect(historical.body.data.map((course: CourseIdentifier) => course.courseId)).not.toContain(
      original.courseId,
    );
    const combined = await request(app.getHttpServer())
      .get('/api/v1/courses?search=Current+private+title&state=DRAFT')
      .set('Cookie', instructorA.cookie)
      .expect(200);
    expect(combined.body.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          courseId: original.courseId,
          currentInitialCandidateId: replacement.currentInitialCandidateId,
        }),
      ]),
    );
  });

  it('keeps a later published revision searchable and private to its current instructor', async () => {
    const published = await createPublishedCourse(
      app,
      instructorA,
      moderator,
      'Initial owner reader title',
    );
    const stableRows = await observer.query(
      `SELECT lesson.stable_lesson_id
       FROM "${plan.schemaName}".catalog_course_revision_lessons lesson
       WHERE lesson.course_revision_id = $1 ORDER BY lesson.lesson_order`,
      [published.currentPublishedRevisionId],
    );
    const stableLessonId = stableRows[0]?.stable_lesson_id;
    expect(typeof stableLessonId).toBe('string');
    const requested = await request(app.getHttpServer())
      .post(`/api/v1/courses/${published.courseId}/revisions`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructorA.cookie)
      .set('X-CSRF-Token', instructorA.csrfToken)
      .send({
        basePublishedRevisionId: published.currentPublishedRevisionId,
        title: 'Later private owner title',
        description: null,
        price: { amount: 0, currency: 'USD' },
        lessons: [
          {
            stableLessonId,
            title: 'Owner lesson',
            order: 0,
            contentProvenanceId: null,
          },
        ],
      })
      .expect(201);
    const revisionId = requested.body.data?.revisionId;
    expect(typeof revisionId).toBe('string');
    await request(app.getHttpServer())
      .post(`/api/v1/courses/${published.courseId}/revisions/${revisionId}/submit`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructorA.cookie)
      .set('X-CSRF-Token', instructorA.csrfToken)
      .send({})
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/v1/moderation/courses/${published.courseId}/revisions/${revisionId}/review`)
      .set('Origin', ORIGIN)
      .set('Cookie', moderator.cookie)
      .set('X-CSRF-Token', moderator.csrfToken)
      .send({ decision: 'ACCEPT', resolvedClassification: 'MINOR', reason: null })
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/v1/moderation/courses/${published.courseId}/revisions/${revisionId}/publish`)
      .set('Origin', ORIGIN)
      .set('Cookie', moderator.cookie)
      .set('X-CSRF-Token', moderator.csrfToken)
      .send({ expectedCourseVersion: published.courseVersion })
      .expect(200);
    const owner = await request(app.getHttpServer())
      .get('/api/v1/courses?search=Later+private+owner+title&state=ACCEPTED')
      .set('Cookie', instructorA.cookie)
      .expect(200);
    expect(owner.body.data.map((row: CourseIdentifier) => row.courseId)).toContain(
      published.courseId,
    );
    await request(app.getHttpServer())
      .get(`/api/v1/courses/${published.courseId}`)
      .set('Cookie', instructorB.cookie)
      .expect(403)
      .expect((response) => expect(response.body.code).toBe('catalog_not_owner'));
  });

  it('does not mutate durable Catalog rows when serving authenticated private reads', async () => {
    const before = await catalogRowCounts(observer, plan);
    await request(app.getHttpServer())
      .get('/api/v1/courses?page=9007199254740991&limit=50')
      .set('Cookie', instructorA.cookie)
      .expect(200);
    const after = await catalogRowCounts(observer, plan);
    expect(after).toEqual(before);
  });

  it('keeps a genuinely published owner course private to its instructor despite public visibility', async () => {
    const published = await createPublishedCourse(
      app,
      instructorA,
      moderator,
      'Published owner course',
    );
    await request(app.getHttpServer()).get(`/api/v1/catalog/${published.courseId}`).expect(200);
    await request(app.getHttpServer())
      .get(`/api/v1/courses/${published.courseId}`)
      .set('Cookie', instructorA.cookie)
      .expect(200);
    const foreign = await request(app.getHttpServer())
      .get(`/api/v1/courses/${published.courseId}`)
      .set('Cookie', instructorB.cookie)
      .expect(403);
    expect(foreign.body.code).toBe('catalog_not_owner');

    await changeVisibility(app, moderator, published.courseId, {
      action: 'UNLIST',
      expectedCourseVersion: published.courseVersion,
    }).expect(200);
    await request(app.getHttpServer()).get(`/api/v1/catalog/${published.courseId}`).expect(404);
    await request(app.getHttpServer())
      .get(`/api/v1/courses/${published.courseId}`)
      .set('Cookie', instructorA.cookie)
      .expect(200);
  });

  it('holds the owner page and its count in one repeatable-read snapshot during a separate commit', async () => {
    const course = await createInitialCourse(app, instructorA, 'Owner snapshot course');
    const source = app.get(DataSource);
    const controlledSource = source as unknown as ControlledDataSource;
    const originalCreateQueryRunner = controlledSource.createQueryRunner;
    const pageSelected = deferred();
    const continueReader = deferred();
    let blocked = false;
    let staleResponse: Promise<Response> | undefined;
    const writer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await writer.initialize();
    controlledSource.createQueryRunner = (mode) => {
      const runner = originalCreateQueryRunner.call(source, mode);
      const controlledRunner = runner as unknown as ControlledQueryRunner;
      const originalQuery = controlledRunner.query.bind(controlledRunner);
      controlledRunner.query = async (...args: QueryRunnerQueryArguments): Promise<unknown> => {
        const result = await originalQuery(...args);
        if (!blocked && args[0].includes('distinctAlias') && args[0].includes('LIMIT')) {
          blocked = true;
          pageSelected.resolve();
          await continueReader.promise;
        }
        return result;
      };
      return runner;
    };
    try {
      staleResponse = request(app.getHttpServer())
        .get('/api/v1/courses?search=Owner+snapshot+course')
        .set('Cookie', instructorA.cookie)
        .then((response) => response);
      await waitFor(pageSelected.promise, 'Expected owner reader to select its bounded page.');
      await writer.query(
        `UPDATE "${plan.schemaName}".catalog_courses SET owner_id = $1 WHERE id = $2`,
        [instructorB.userId, course.courseId],
      );
      continueReader.resolve();
      const stale = await staleResponse;
      expect(stale.status).toBe(200);
      expect(stale.body.meta.totalItems).toBe(1);
      expect(stale.body.data).toEqual([expect.objectContaining({ courseId: course.courseId })]);
    } finally {
      continueReader.resolve();
      await staleResponse?.catch(() => undefined);
      controlledSource.createQueryRunner = originalCreateQueryRunner;
      await writer.destroy();
    }
    await request(app.getHttpServer())
      .get('/api/v1/courses?search=Owner+snapshot+course')
      .set('Cookie', instructorA.cookie)
      .expect(200)
      .expect((response) =>
        expect(response.body).toMatchObject({ data: [], meta: { totalItems: 0 } }),
      );
  });

  it('honors the authorization snapshot once, then rejects reads after a committed capability revocation', async () => {
    const course = await createInitialCourse(app, instructorA, 'Capability snapshot course');
    const source = app.get(DataSource);
    const controlledSource = source as unknown as ControlledDataSource;
    const originalCreateQueryRunner = controlledSource.createQueryRunner;
    const pageSelected = deferred();
    const continueReader = deferred();
    let blocked = false;
    let inFlight: Promise<Response> | undefined;
    controlledSource.createQueryRunner = (mode) => {
      const runner = originalCreateQueryRunner.call(source, mode);
      const controlledRunner = runner as unknown as ControlledQueryRunner;
      const originalQuery = controlledRunner.query.bind(controlledRunner);
      controlledRunner.query = async (...args: QueryRunnerQueryArguments): Promise<unknown> => {
        const result = await originalQuery(...args);
        if (!blocked && args[0].includes('distinctAlias') && args[0].includes('LIMIT')) {
          blocked = true;
          pageSelected.resolve();
          await continueReader.promise;
        }
        return result;
      };
      return runner;
    };
    try {
      inFlight = request(app.getHttpServer())
        .get('/api/v1/courses?search=Capability+snapshot+course')
        .set('Cookie', instructorA.cookie)
        .then((response) => response);
      await waitFor(
        pageSelected.promise,
        'Expected the authorization snapshot to reach the page read.',
      );
      await observer.query(
        `UPDATE "${plan.schemaName}".identity_access_capabilities
         SET active = false WHERE user_id = $1 AND capability = 'instructor'`,
        [instructorA.userId],
      );
      continueReader.resolve();
      const inSnapshot = await inFlight;
      expect(inSnapshot.status).toBe(200);
      expect(inSnapshot.body.data).toEqual([
        expect.objectContaining({ courseId: course.courseId }),
      ]);
      await request(app.getHttpServer())
        .get('/api/v1/courses')
        .set('Cookie', instructorA.cookie)
        .expect(403)
        .expect((response) => expect(response.body.code).toBe('catalog_instructor_required'));
      await request(app.getHttpServer())
        .get(`/api/v1/courses/${course.courseId}`)
        .set('Cookie', instructorA.cookie)
        .expect(403)
        .expect((response) => expect(response.body.code).toBe('catalog_instructor_required'));
    } finally {
      continueReader.resolve();
      await inFlight?.catch(() => undefined);
      controlledSource.createQueryRunner = originalCreateQueryRunner;
      await observer.query(
        `UPDATE "${plan.schemaName}".identity_access_capabilities
         SET active = true WHERE user_id = $1 AND capability = 'instructor'`,
        [instructorA.userId],
      );
    }
  });

  it('fails closed for malformed current pointers only when title or state filtering needs a current revision', async () => {
    const noPointer = await createInitialCourse(app, instructorA, 'Malformed no pointer');
    const bothPointers = await createPublishedCourse(
      app,
      instructorA,
      moderator,
      'Malformed both pointers',
    );
    const draftPublished = await createPublishedCourse(
      app,
      instructorA,
      moderator,
      'Malformed published draft',
    );
    await observer.query(
      `UPDATE "${plan.schemaName}".catalog_courses
       SET current_initial_candidate_id = NULL, current_published_revision_id = NULL WHERE id = $1`,
      [noPointer.courseId],
    );
    await observer.query(
      `UPDATE "${plan.schemaName}".catalog_courses
       SET current_initial_candidate_id = current_published_revision_id WHERE id = $1`,
      [bothPointers.courseId],
    );
    await observer.query(
      `UPDATE "${plan.schemaName}".catalog_course_revisions SET lifecycle = 'DRAFT' WHERE id = $1`,
      [draftPublished.currentPublishedRevisionId],
    );
    const byTitle = await request(app.getHttpServer())
      .get('/api/v1/courses?page=1&limit=50&search=Malformed')
      .set('Cookie', instructorA.cookie)
      .expect(200);
    const byState = await request(app.getHttpServer())
      .get('/api/v1/courses?page=1&limit=50&state=DRAFT')
      .set('Cookie', instructorA.cookie)
      .expect(200);
    const invalidIds = [noPointer.courseId, bothPointers.courseId, draftPublished.courseId];
    const titleIds = byTitle.body.data.map((course: CourseIdentifier) => course.courseId);
    const stateIds = byState.body.data.map((course: CourseIdentifier) => course.courseId);
    expect(titleIds).toHaveLength(byTitle.body.meta.totalItems);
    expect(stateIds).toHaveLength(byState.body.meta.totalItems);
    for (const invalidId of invalidIds) {
      expect(titleIds).not.toContain(invalidId);
      expect(stateIds).not.toContain(invalidId);
    }
    await expect(
      observer.query(
        `UPDATE "${plan.schemaName}".catalog_courses
         SET current_initial_candidate_id = $1 WHERE id = $2`,
        [bothPointers.currentPublishedRevisionId, noPointer.courseId],
      ),
    ).rejects.toThrow();
  });

  it('accepts explicitly bodyless GETs and rejects bodies, malformed octets, and noncanonical query values', async () => {
    const own = await createInitialCourse(app, instructorB, 'Bodyless boundary course');
    await request(app.getHttpServer())
      .get('/api/v1/courses')
      .set('Cookie', instructorB.cookie)
      .set('Content-Length', '0')
      .expect(200);
    await request(app.getHttpServer())
      .get(`/api/v1/courses/${own.courseId}`)
      .set('Cookie', instructorB.cookie)
      .set('Content-Length', '0')
      .expect(200);
    for (const path of ['/api/v1/courses', `/api/v1/courses/${own.courseId}`]) {
      await request(app.getHttpServer())
        .get(path)
        .set('Cookie', instructorB.cookie)
        .set('Content-Length', '1')
        .expect(400);
    }
    for (const query of ['search=%E0%A4%A', 'search=%', 'page=9007199254740992']) {
      await request(app.getHttpServer())
        .get(`/api/v1/courses?${query}`)
        .set('Cookie', instructorB.cookie)
        .expect(400);
    }
    await request(app.getHttpServer())
      .get('/api/v1/courses?search=%00')
      .set('Cookie', instructorB.cookie)
      .expect(200)
      .expect((response) => expect(response.body.data).toEqual([]));
  });

  it('exposes list and detail in generated OpenAPI with authenticated error contracts', async () => {
    const document = await request(app.getHttpServer()).get('/api/v1/docs-json').expect(200);
    const paths = document.body.paths as Record<string, Record<string, unknown>>;
    const schemas = document.body.components.schemas as Record<string, Record<string, unknown>>;
    expect(paths['/api/v1/courses']?.get).toEqual(expect.any(Object));
    expect(paths['/api/v1/courses/{courseId}']?.get).toEqual(expect.any(Object));
    const listResponses = (paths['/api/v1/courses']?.get as { responses?: unknown }).responses;
    const detailResponses = (paths['/api/v1/courses/{courseId}']?.get as { responses?: unknown })
      .responses;
    expect(listResponses).toEqual(
      expect.objectContaining({
        '200': expect.any(Object),
        '400': expect.any(Object),
        '401': expect.any(Object),
        '403': expect.any(Object),
      }),
    );
    expect(detailResponses).toEqual(
      expect.objectContaining({
        '200': expect.any(Object),
        '400': expect.any(Object),
        '401': expect.any(Object),
        '403': expect.any(Object),
        '404': expect.any(Object),
      }),
    );
    const listSchema = resolveResponseSchema(
      schemas,
      responseByStatus(listResponses as Record<string, unknown>, '200'),
    );
    const detailSchema = resolveResponseSchema(
      schemas,
      responseByStatus(detailResponses as Record<string, unknown>, '200'),
    );
    const listData = resolveSchema(schemas, propertyOf(listSchema, 'data'));
    const detailData = resolveSchema(schemas, propertyOf(detailSchema, 'data'));
    expect(listData.type).toBe('array');
    const listItems = listData.items;
    if (typeof listItems !== 'object' || listItems === null || Array.isArray(listItems)) {
      throw new Error('Expected list item schema.');
    }
    const authorCourse = resolveSchema(schemas, listItems as Record<string, unknown>);
    expect(detailData).toEqual(authorCourse);
    expect(authorCourse.properties).toEqual(
      expect.objectContaining({
        courseId: expect.objectContaining({ format: 'uuid', type: 'string' }),
        ownerId: expect.objectContaining({ format: 'uuid', type: 'string' }),
        currentInitialCandidateId: expect.objectContaining({
          format: 'uuid',
          nullable: true,
          type: 'string',
        }),
        currentPublishedRevisionId: expect.objectContaining({
          format: 'uuid',
          nullable: true,
          type: 'string',
        }),
        courseVersion: expect.objectContaining({ minimum: 0, type: 'integer' }),
        updatedAt: expect.objectContaining({ format: 'date-time', type: 'string' }),
      }),
    );
    expect([...requiredKeys(authorCourse)].sort()).toEqual([
      'courseId',
      'courseVersion',
      'currentInitialCandidateId',
      'currentPublishedRevisionId',
      'ownerId',
      'updatedAt',
    ]);
    const meta = resolveSchema(schemas, propertyOf(listSchema, 'meta'));
    const links = resolveSchema(schemas, propertyOf(listSchema, 'links'));
    expect([...requiredKeys(meta)].sort()).toEqual([
      'currentPage',
      'itemsPerPage',
      'totalItems',
      'totalPages',
    ]);
    expect(Object.keys(propertiesOf(links)).sort()).toEqual([
      'current',
      'first',
      'last',
      'next',
      'previous',
    ]);
    for (const operation of [
      paths['/api/v1/courses']?.get,
      paths['/api/v1/courses/{courseId}']?.get,
    ]) {
      expect(operationUsesSessionCookie(operation, document.body.components.securitySchemes)).toBe(
        true,
      );
    }
  });
});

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

async function createInitialCourse(
  application: INestApplication,
  instructor: AuthenticatedActor,
  title: string,
): Promise<{ readonly courseId: string; readonly currentInitialCandidateId: string }> {
  const response = await request(application.getHttpServer())
    .post('/api/v1/courses')
    .set('Origin', ORIGIN)
    .set('Cookie', instructor.cookie)
    .set('X-CSRF-Token', instructor.csrfToken)
    .send({
      title,
      description: null,
      price: { amount: 0, currency: 'USD' },
      lessons: [{ title: 'Owner lesson', order: 0, contentProvenanceId: null }],
    })
    .expect(201);
  const courseId = response.body.data?.courseId;
  const currentInitialCandidateId = response.body.data?.currentInitialCandidateId;
  if (typeof courseId !== 'string' || typeof currentInitialCandidateId !== 'string') {
    throw new Error('Expected created owner Course identifiers.');
  }
  return { courseId, currentInitialCandidateId };
}

async function replaceInitialCourse(
  application: INestApplication,
  instructor: AuthenticatedActor,
  course: InitialCourse,
  title: string,
): Promise<Pick<InitialCourse, 'currentInitialCandidateId'>> {
  const response = await request(application.getHttpServer())
    .post(
      `/api/v1/courses/${course.courseId}/initial-candidates/${course.currentInitialCandidateId}/replace`,
    )
    .set('Origin', ORIGIN)
    .set('Cookie', instructor.cookie)
    .set('X-CSRF-Token', instructor.csrfToken)
    .send({
      title,
      description: null,
      price: { amount: 0, currency: 'USD' },
      lessons: [{ title: 'Replacement lesson', order: 0, contentProvenanceId: null }],
    })
    .expect(201);
  const currentInitialCandidateId = response.body.data?.currentInitialCandidateId;
  if (typeof currentInitialCandidateId !== 'string') {
    throw new Error('Expected replacement current initial candidate identifier.');
  }
  return { currentInitialCandidateId };
}

async function createPublishedCourse(
  application: INestApplication,
  instructor: AuthenticatedActor,
  moderator: AuthenticatedActor,
  title: string,
): Promise<PublishedCourse> {
  const initial = await createInitialCourse(application, instructor, title);
  const submit = await request(application.getHttpServer())
    .post(
      `/api/v1/courses/${initial.courseId}/revisions/${initial.currentInitialCandidateId}/submit`,
    )
    .set('Origin', ORIGIN)
    .set('Cookie', instructor.cookie)
    .set('X-CSRF-Token', instructor.csrfToken)
    .send({})
    .expect(200);
  await request(application.getHttpServer())
    .post(
      `/api/v1/moderation/courses/${initial.courseId}/revisions/${initial.currentInitialCandidateId}/review`,
    )
    .set('Origin', ORIGIN)
    .set('Cookie', moderator.cookie)
    .set('X-CSRF-Token', moderator.csrfToken)
    .send({ decision: 'ACCEPT' })
    .expect(200);
  const published = await request(application.getHttpServer())
    .post(
      `/api/v1/moderation/courses/${initial.courseId}/revisions/${initial.currentInitialCandidateId}/publish`,
    )
    .set('Origin', ORIGIN)
    .set('Cookie', moderator.cookie)
    .set('X-CSRF-Token', moderator.csrfToken)
    .send({ expectedCourseVersion: submit.body.data.courseVersion })
    .expect(200);
  const currentPublishedRevisionId = published.body.data?.publishedRevisionId;
  const courseVersion = published.body.data?.courseVersion;
  if (typeof currentPublishedRevisionId !== 'string' || typeof courseVersion !== 'number') {
    throw new Error('Expected published Course identifiers and version.');
  }
  return { courseId: initial.courseId, currentPublishedRevisionId, courseVersion };
}

function changeVisibility(
  application: INestApplication,
  moderator: AuthenticatedActor,
  courseId: string,
  input: UnlistInput,
): Test {
  return request(application.getHttpServer())
    .post(`/api/v1/moderation/courses/${courseId}/public-visibility`)
    .set('Origin', ORIGIN)
    .set('Cookie', moderator.cookie)
    .set('X-CSRF-Token', moderator.csrfToken)
    .send(input);
}

async function catalogRowCounts(
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
): Promise<Readonly<Record<string, number>>> {
  const tables = [
    'catalog_courses',
    'catalog_course_revisions',
    'catalog_course_publication_history',
  ];
  const counts = await Promise.all(
    tables.map(async (table) => {
      const rows = await source.query(
        `SELECT count(*)::integer AS count FROM "${currentPlan.schemaName}"."${table}"`,
      );
      return [table, rows[0]?.count] as const;
    }),
  );
  return Object.fromEntries(counts);
}

async function createAuthenticatedUser(
  application: INestApplication,
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
): Promise<AuthenticatedActor> {
  const email = `catalog-author-read-${randomBytes(8).toString('hex')}@example.test`;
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
  const rows = await source.query(
    `SELECT id FROM "${currentPlan.schemaName}".identity_users WHERE normalized_email = $1`,
    [email],
  );
  const userId = rows[0]?.id;
  if (typeof userId !== 'string') throw new Error('Expected registered Catalog actor.');
  return { cookie, csrfToken: await activeCsrf(application, cookie), userId };
}

async function bootstrap(
  application: INestApplication,
): Promise<{ readonly cookie: string; readonly csrfToken: string }> {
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
  const cookie = response.headers['set-cookie']?.[0];
  if (typeof cookie !== 'string') throw new Error('Expected session cookie.');
  return cookie.split(';')[0] ?? '';
}

function readCsrf(response: Response): string {
  const csrfToken = response.body?.data?.csrfToken;
  if (typeof csrfToken !== 'string') throw new Error('Expected CSRF token.');
  return csrfToken;
}

function resolveResponseSchema(
  schemas: Record<string, Record<string, unknown>>,
  response: Record<string, unknown>,
): Record<string, unknown> {
  const content = response.content;
  if (typeof content !== 'object' || content === null || Array.isArray(content)) {
    throw new Error('Expected OpenAPI response content.');
  }
  const json = (content as Record<string, unknown>)['application/json'];
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    throw new Error('Expected OpenAPI JSON response content.');
  }
  const schema = (json as Record<string, unknown>).schema;
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
    throw new Error('Expected OpenAPI response schema.');
  }
  return resolveSchema(schemas, schema as Record<string, unknown>);
}

function resolveSchema(
  schemas: Record<string, Record<string, unknown>>,
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const reference = schema.$ref;
  if (reference === undefined) return schema;
  if (typeof reference !== 'string' || !reference.startsWith('#/components/schemas/')) {
    throw new Error('Expected a component schema reference.');
  }
  const resolved = schemas[reference.slice('#/components/schemas/'.length)];
  if (resolved === undefined) throw new Error('Expected referenced OpenAPI component.');
  return resolved;
}

function propertyOf(schema: Record<string, unknown>, key: string): Record<string, unknown> {
  const property = propertiesOf(schema)[key];
  if (property === undefined) throw new Error(`Expected OpenAPI property ${key}.`);
  return property;
}

function propertiesOf(schema: Record<string, unknown>): Record<string, Record<string, unknown>> {
  const properties = schema.properties;
  if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
    throw new Error('Expected OpenAPI object properties.');
  }
  return properties as Record<string, Record<string, unknown>>;
}

function requiredKeys(schema: Record<string, unknown>): readonly string[] {
  const required = schema.required;
  if (!Array.isArray(required) || !required.every((key) => typeof key === 'string')) {
    throw new Error('Expected OpenAPI required property list.');
  }
  return required;
}

function responseByStatus(
  responses: Record<string, unknown>,
  status: string,
): Record<string, unknown> {
  const response = responses[status];
  if (typeof response !== 'object' || response === null || Array.isArray(response)) {
    throw new Error(`Expected OpenAPI ${status} response.`);
  }
  return response as Record<string, unknown>;
}

function operationUsesSessionCookie(operation: unknown, securitySchemes: unknown): boolean {
  if (typeof operation !== 'object' || operation === null || Array.isArray(operation)) return false;
  if (
    typeof securitySchemes !== 'object' ||
    securitySchemes === null ||
    Array.isArray(securitySchemes)
  ) {
    return false;
  }
  const security = (operation as Record<string, unknown>).security;
  if (!Array.isArray(security)) return false;
  const schemes = securitySchemes as Record<string, unknown>;
  return security.some((requirement) => {
    if (typeof requirement !== 'object' || requirement === null || Array.isArray(requirement))
      return false;
    return Object.keys(requirement as Record<string, unknown>).some((name) => {
      const scheme = schemes[name];
      return (
        typeof scheme === 'object' &&
        scheme !== null &&
        !Array.isArray(scheme) &&
        (scheme as Record<string, unknown>).in === 'cookie' &&
        (scheme as Record<string, unknown>).name === '__Host-session'
      );
    });
  });
}

function deferred(): Deferred {
  let resolvePromise: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });
  if (resolvePromise === undefined) throw new Error('Expected deferred resolver.');
  return { promise, resolve: resolvePromise };
}

async function waitFor(promise: Promise<void>, message: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), 10_000);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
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
