import { randomBytes, randomUUID } from 'node:crypto';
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

interface PublishedCourse {
  readonly courseId: string;
  readonly courseVersion: number;
  readonly revisionId: string;
}

type CatalogCapability = 'content_moderator' | 'instructor';
type PublicVisibilityAction =
  'RESTRICT_AFFECTED_LESSONS' | 'RESTRICT_WHOLE_COURSE' | 'RELIST' | 'UNLIST';
type PublicRestrictionReason = 'DANGEROUS_OR_RIGHTS' | 'SIGNIFICANT_ERROR';

interface PublishedCourseInput {
  readonly title: string;
  readonly description: string | null;
  readonly lessons: readonly PublicLessonInput[];
  readonly price: PublicPriceInput;
}

interface PublicLessonInput {
  readonly title: string;
  readonly order: number;
}

interface PublicPriceInput {
  readonly amount: number;
  readonly currency: string;
}

interface PublicVisibilityInput {
  readonly action: PublicVisibilityAction;
  readonly expectedCourseVersion: number;
  readonly reason?: PublicRestrictionReason;
  readonly affectedStableLessonIds?: readonly string[];
}

interface PublicCatalogCourseResponse {
  readonly courseId: string;
}

interface InitialMarkerCourseInput {
  readonly courseId: string;
  readonly title: string;
  readonly publishedAt: string;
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

describe('Public Catalog HTTP', () => {
  let app: INestApplication;
  let instructor: AuthenticatedActor;
  let moderator: AuthenticatedActor;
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
    app = await NestFactory.create(AppModule, { abortOnError: false, logger: false });
    configureApplication(app);
    await app.init();
    instructor = await createInstructor(app, observer, plan);
    moderator = await createModerator(app, observer, plan);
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

  it('exposes an anonymous empty public page envelope', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/catalog')
      .set('Origin', ORIGIN)
      .expect(200);

    expect(response.body).toEqual({
      data: [],
      meta: { page: 1, limit: 20, totalPages: 0, totalItems: 0 },
      links: {
        self: '/api/v1/catalog?page=1&limit=20',
        first: '/api/v1/catalog?page=1&limit=20',
        last: '/api/v1/catalog?page=1&limit=20',
        previous: null,
        next: null,
      },
    });
  });

  it('keeps public detail unavailable states indistinguishable and validates a malformed id', async () => {
    const missing = await request(app.getHttpServer())
      .get('/api/v1/catalog/00000000-0000-4000-8000-000000000001')
      .set('Origin', ORIGIN)
      .expect(404);

    expect(missing.body).toEqual(
      expect.objectContaining({
        status: 404,
        code: 'catalog_not_public',
      }),
    );

    const malformed = await request(app.getHttpServer())
      .get('/api/v1/catalog/not-a-uuid')
      .set('Origin', ORIGIN)
      .expect(400);

    expect(malformed.body).toEqual(
      expect.objectContaining({
        status: 400,
        code: 'validation_error',
      }),
    );
  });

  it('rejects unsupported Catalog query grammar at the HTTP boundary', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/catalog?limit=51&sort=title%3AASC&filter%5Bunknown%5D=value')
      .set('Origin', ORIGIN)
      .expect(400);

    expect(response.body).toEqual(
      expect.objectContaining({
        status: 400,
        code: 'validation_error',
      }),
    );
  });

  it('lists and reads only the approved immutable public projection', async () => {
    const published = await createPublishedCourse(app, instructor, moderator, {
      title: 'Public Catalog course',
      description: 'private author description',
      lessons: [
        { title: 'First public lesson', order: 0 },
        { title: 'Second public lesson', order: 1 },
      ],
      price: { amount: 1250, currency: 'USD' },
    });

    const list = await request(app.getHttpServer()).get('/api/v1/catalog').expect(200);
    expect(list.body.data).toEqual([
      {
        courseId: published.courseId,
        title: 'Public Catalog course',
        summary: null,
        price: { amount: 1250, currency: 'USD' },
        publishedAt: expect.any(String),
        curriculum: [
          { title: 'First public lesson', order: 0 },
          { title: 'Second public lesson', order: 1 },
        ],
      },
    ]);
    expect(JSON.stringify(list.body)).not.toContain('private author description');
    expect(JSON.stringify(list.body)).not.toContain('contentProvenanceId');

    const detail = await request(app.getHttpServer())
      .get(`/api/v1/catalog/${published.courseId}`)
      .expect(200);
    expect(detail.body.data).toEqual(list.body.data[0]);

    const descriptionSearch = await request(app.getHttpServer())
      .get('/api/v1/catalog?search=private+author+description')
      .expect(200);
    expect(descriptionSearch.body.data).toEqual([]);
  });

  it('hides whole-restricted courses and suppresses only restricted lesson titles', async () => {
    const published = await createPublishedCourse(app, instructor, moderator, {
      title: 'Visibility test course',
      description: null,
      lessons: [
        { title: 'Visible lesson', order: 0 },
        { title: 'Restricted lesson', order: 1 },
      ],
      price: { amount: 0, currency: 'USD' },
    });
    const stableLessonId = await currentStableLessonId(observer, plan, published.courseId, 1);

    await changeVisibility(app, moderator, published.courseId, {
      action: 'RESTRICT_AFFECTED_LESSONS',
      expectedCourseVersion: published.courseVersion,
      reason: 'SIGNIFICANT_ERROR',
      affectedStableLessonIds: [stableLessonId],
    }).expect(200);

    const partial = await request(app.getHttpServer())
      .get(`/api/v1/catalog/${published.courseId}`)
      .expect(200);
    expect(partial.body.data.curriculum).toEqual([{ title: 'Visible lesson', order: 0 }]);

    await changeVisibility(app, moderator, published.courseId, {
      action: 'RESTRICT_WHOLE_COURSE',
      expectedCourseVersion: published.courseVersion + 1,
      reason: 'DANGEROUS_OR_RIGHTS',
    }).expect(200);

    await request(app.getHttpServer())
      .get('/api/v1/catalog?search=Visibility+test+course')
      .expect(200)
      .expect((response) => {
        expect(response.body.data).toEqual([]);
        expect(response.body.meta.totalItems).toBe(0);
      });
    await request(app.getHttpServer())
      .get(`/api/v1/catalog/${published.courseId}`)
      .expect(404)
      .expect((response) => expect(response.body.code).toBe('catalog_not_public'));
  });

  it('restores a deliberately unlisted course only after a moderator relists it', async () => {
    const published = await createPublishedCourse(app, instructor, moderator, {
      title: 'Relistable public course',
      description: null,
      lessons: [{ title: 'Catalog lesson', order: 0 }],
      price: { amount: 500, currency: 'USD' },
    });

    await changeVisibility(app, moderator, published.courseId, {
      action: 'UNLIST',
      expectedCourseVersion: published.courseVersion,
    }).expect(200);
    await request(app.getHttpServer())
      .get(`/api/v1/catalog/${published.courseId}`)
      .expect(404)
      .expect((response) => expect(response.body.code).toBe('catalog_not_public'));

    await changeVisibility(app, moderator, published.courseId, {
      action: 'RELIST',
      expectedCourseVersion: published.courseVersion + 1,
    }).expect(200);
    await request(app.getHttpServer())
      .get(`/api/v1/catalog/${published.courseId}`)
      .expect(200)
      .expect((response) => expect(response.body.data.courseId).toBe(published.courseId));
  });

  it('carries independently verified partial P4 restrictions across later publication without position-based lesson suppression', async () => {
    const published = await createPublishedCourse(app, instructor, moderator, {
      title: 'Carried restriction course',
      description: null,
      lessons: [
        { title: 'Unrestricted retained lesson', order: 0 },
        { title: 'Restricted historical lesson', order: 1 },
      ],
      price: { amount: 0, currency: 'USD' },
    });
    const restrictedStableLessonId = await currentStableLessonId(
      observer,
      plan,
      published.courseId,
      1,
    );

    await changeVisibility(app, moderator, published.courseId, {
      action: 'RESTRICT_AFFECTED_LESSONS',
      expectedCourseVersion: published.courseVersion,
      reason: 'SIGNIFICANT_ERROR',
      affectedStableLessonIds: [restrictedStableLessonId],
    }).expect(200);
    await changeVisibility(app, moderator, published.courseId, {
      action: 'UNLIST',
      expectedCourseVersion: published.courseVersion + 1,
    }).expect(200);
    await changeVisibility(app, moderator, published.courseId, {
      action: 'RELIST',
      expectedCourseVersion: published.courseVersion + 2,
    }).expect(200);
    const carriedEvent = await observer.query(
      `SELECT current_event_id, marker_history_id
       FROM "${plan.schemaName}".catalog_course_public_visibility_states WHERE course_id = $1`,
      [published.courseId],
    );
    const carriedEventId = carriedEvent[0]?.current_event_id;
    expect(typeof carriedEventId).toBe('string');
    expect(carriedEvent).toEqual([{ current_event_id: carriedEventId, marker_history_id: null }]);

    const later = await request(app.getHttpServer())
      .post(`/api/v1/courses/${published.courseId}/revisions`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({
        basePublishedRevisionId: published.revisionId,
        title: 'Carried restriction later course',
        description: null,
        price: { amount: 0, currency: 'USD' },
        lessons: [
          {
            stableLessonId: await currentStableLessonId(observer, plan, published.courseId, 0),
            title: 'Unrestricted retained lesson',
            order: 0,
            contentProvenanceId: null,
          },
          {
            title: 'New lesson at former restricted position',
            order: 1,
            contentProvenanceId: null,
          },
        ],
      })
      .expect(201);
    const laterRevisionId = later.body.data?.revisionId;
    expect(typeof laterRevisionId).toBe('string');
    await request(app.getHttpServer())
      .post(`/api/v1/courses/${published.courseId}/revisions/${laterRevisionId}/submit`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({})
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/v1/moderation/courses/${published.courseId}/revisions/${laterRevisionId}/review`)
      .set('Origin', ORIGIN)
      .set('Cookie', moderator.cookie)
      .set('X-CSRF-Token', moderator.csrfToken)
      .send({ decision: 'ACCEPT', resolvedClassification: 'MINOR', reason: null })
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/v1/moderation/courses/${published.courseId}/revisions/${laterRevisionId}/publish`)
      .set('Origin', ORIGIN)
      .set('Cookie', moderator.cookie)
      .set('X-CSRF-Token', moderator.csrfToken)
      .send({ expectedCourseVersion: published.courseVersion + 3 })
      .expect(200);

    const publicLater = await request(app.getHttpServer())
      .get(`/api/v1/catalog/${published.courseId}`)
      .expect(200);
    expect(publicLater.body.data.curriculum).toEqual([
      { title: 'Unrestricted retained lesson', order: 0 },
      { title: 'New lesson at former restricted position', order: 1 },
    ]);
    const durableVisibility = await observer.query(
      `SELECT listing_state, restriction_scope, course_version
       FROM "${plan.schemaName}".catalog_course_public_visibility_states WHERE course_id = $1`,
      [published.courseId],
    );
    expect(durableVisibility).toEqual([
      {
        listing_state: 'LISTED',
        restriction_scope: 'AFFECTED_LESSONS',
        course_version: published.courseVersion + 4,
      },
    ]);
    await changeVisibility(app, moderator, published.courseId, {
      action: 'UNLIST',
      expectedCourseVersion: published.courseVersion + 4,
    }).expect(200);
    await changeVisibility(app, moderator, published.courseId, {
      action: 'RELIST',
      expectedCourseVersion: published.courseVersion + 5,
    }).expect(200);
    const rollback = await request(app.getHttpServer())
      .post(
        `/api/v1/moderation/courses/${published.courseId}/minor-corrections/${laterRevisionId}/rollback`,
      )
      .set('Origin', ORIGIN)
      .set('Cookie', moderator.cookie)
      .set('X-CSRF-Token', moderator.csrfToken)
      .send({ expectedCourseVersion: published.courseVersion + 6, reason: null })
      .expect(200);
    expect(rollback.body.data).toEqual(
      expect.objectContaining({
        courseId: published.courseId,
        restoredRevisionId: published.revisionId,
        courseVersion: published.courseVersion + 7,
        rolledBackAt: expect.any(String),
      }),
    );
    const restored = await request(app.getHttpServer())
      .get(`/api/v1/catalog/${published.courseId}`)
      .expect(200);
    expect(restored.body.data.curriculum).toEqual([
      { title: 'Unrestricted retained lesson', order: 0 },
    ]);
    const rollbackHistory = await observer.query(
      `SELECT transition_kind, published_at
       FROM "${plan.schemaName}".catalog_course_publication_history
       WHERE course_id = $1 ORDER BY course_version DESC LIMIT 1`,
      [published.courseId],
    );
    expect(rollbackHistory).toEqual([
      { transition_kind: 'ROLLBACK', published_at: expect.any(Date) },
    ]);
    expect(new Date(rollback.body.data.rolledBackAt).getTime()).toBe(
      new Date(rollbackHistory[0]?.published_at as Date).getTime(),
    );
    const oldEvent = await observer.query(
      `SELECT id FROM "${plan.schemaName}".catalog_course_public_visibility_events WHERE id = $1`,
      [carriedEventId],
    );
    expect(oldEvent).toEqual([{ id: carriedEventId }]);
    await changeVisibility(app, moderator, published.courseId, {
      action: 'UNLIST',
      expectedCourseVersion: published.courseVersion + 7,
    }).expect(200);
  });

  it('keeps a P4-restricted retained stable lesson hidden after a later revision moves it', async () => {
    const published = await createPublishedCourse(app, instructor, moderator, {
      title: 'Moved retained restriction course',
      description: null,
      lessons: [
        { title: 'Visible source first lesson', order: 0 },
        { title: 'Restricted moved lesson', order: 1 },
        { title: 'Visible source last lesson', order: 2 },
      ],
      price: { amount: 0, currency: 'USD' },
    });
    const firstStableLessonId = await currentStableLessonId(observer, plan, published.courseId, 0);
    const restrictedStableLessonId = await currentStableLessonId(
      observer,
      plan,
      published.courseId,
      1,
    );
    const lastStableLessonId = await currentStableLessonId(observer, plan, published.courseId, 2);

    await changeVisibility(app, moderator, published.courseId, {
      action: 'RESTRICT_AFFECTED_LESSONS',
      expectedCourseVersion: published.courseVersion,
      reason: 'SIGNIFICANT_ERROR',
      affectedStableLessonIds: [restrictedStableLessonId],
    }).expect(200);

    const later = await request(app.getHttpServer())
      .post(`/api/v1/courses/${published.courseId}/revisions`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({
        basePublishedRevisionId: published.revisionId,
        title: 'Moved retained restriction later course',
        description: null,
        price: { amount: 0, currency: 'USD' },
        lessons: [
          {
            stableLessonId: restrictedStableLessonId,
            title: 'Restricted moved lesson',
            order: 0,
            contentProvenanceId: null,
          },
          {
            stableLessonId: firstStableLessonId,
            title: 'Visible source first lesson',
            order: 1,
            contentProvenanceId: null,
          },
          {
            stableLessonId: lastStableLessonId,
            title: 'Visible source last lesson',
            order: 2,
            contentProvenanceId: null,
          },
        ],
      })
      .expect(201);
    const laterRevisionId = later.body.data?.revisionId;
    expect(typeof laterRevisionId).toBe('string');
    await request(app.getHttpServer())
      .post(`/api/v1/courses/${published.courseId}/revisions/${laterRevisionId}/submit`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({})
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/v1/moderation/courses/${published.courseId}/revisions/${laterRevisionId}/review`)
      .set('Origin', ORIGIN)
      .set('Cookie', moderator.cookie)
      .set('X-CSRF-Token', moderator.csrfToken)
      .send({ decision: 'ACCEPT', resolvedClassification: 'MINOR', reason: null })
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/v1/moderation/courses/${published.courseId}/revisions/${laterRevisionId}/publish`)
      .set('Origin', ORIGIN)
      .set('Cookie', moderator.cookie)
      .set('X-CSRF-Token', moderator.csrfToken)
      .send({ expectedCourseVersion: published.courseVersion + 1 })
      .expect(200);

    const retainedMovedRow = await observer.query(
      `SELECT stable_lesson_id, lesson_order
       FROM "${plan.schemaName}".catalog_course_revision_lessons
       WHERE course_revision_id = $1 AND stable_lesson_id = $2`,
      [laterRevisionId, restrictedStableLessonId],
    );
    expect(retainedMovedRow).toEqual([
      { stable_lesson_id: restrictedStableLessonId, lesson_order: 0 },
    ]);
    const list = await request(app.getHttpServer())
      .get('/api/v1/catalog?search=Moved+retained+restriction+later')
      .expect(200);
    expect(list.body.meta).toEqual({ page: 1, limit: 20, totalPages: 1, totalItems: 1 });
    expect(list.body.data.map((course: PublicCatalogCourseResponse) => course.courseId)).toEqual([
      published.courseId,
    ]);
    const detail = await request(app.getHttpServer())
      .get(`/api/v1/catalog/${published.courseId}`)
      .expect(200);
    expect(detail.body.data).toEqual(
      expect.objectContaining({
        courseId: published.courseId,
        title: 'Moved retained restriction later course',
        curriculum: [
          { title: 'Visible source first lesson', order: 1 },
          { title: 'Visible source last lesson', order: 2 },
        ],
      }),
    );
  });

  it('applies bounded filters and emits canonical first, middle, last, empty, and out-of-range links', async () => {
    for (const suffix of ['one', 'two', 'three']) {
      await createPublishedCourse(app, instructor, moderator, {
        title: `Page set ${suffix}`,
        description: null,
        lessons: [{ title: 'Page lesson', order: 0 }],
        price: { amount: 1000, currency: 'USD' },
      });
    }

    const first = await request(app.getHttpServer())
      .get('/api/v1/catalog?search=Page+set&limit=1')
      .expect(200);
    expect(first.body.meta).toEqual({ page: 1, limit: 1, totalPages: 3, totalItems: 3 });
    expect(first.body.links).toEqual({
      self: '/api/v1/catalog?page=1&limit=1&search=Page+set',
      first: '/api/v1/catalog?page=1&limit=1&search=Page+set',
      last: '/api/v1/catalog?page=3&limit=1&search=Page+set',
      previous: null,
      next: '/api/v1/catalog?page=2&limit=1&search=Page+set',
    });

    const middle = await request(app.getHttpServer())
      .get('/api/v1/catalog?limit=1&page=2&search=Page+set')
      .expect(200);
    expect(middle.body.data).toHaveLength(1);
    expect(middle.body.links).toEqual({
      self: '/api/v1/catalog?page=2&limit=1&search=Page+set',
      first: '/api/v1/catalog?page=1&limit=1&search=Page+set',
      last: '/api/v1/catalog?page=3&limit=1&search=Page+set',
      previous: '/api/v1/catalog?page=1&limit=1&search=Page+set',
      next: '/api/v1/catalog?page=3&limit=1&search=Page+set',
    });

    const pastEnd = await request(app.getHttpServer())
      .get('/api/v1/catalog?search=Page+set&page=9&limit=1')
      .expect(200);
    expect(pastEnd.body.data).toEqual([]);
    expect(pastEnd.body.meta).toEqual({ page: 9, limit: 1, totalPages: 3, totalItems: 3 });
    expect(pastEnd.body.links).toEqual({
      self: '/api/v1/catalog?page=9&limit=1&search=Page+set',
      first: '/api/v1/catalog?page=1&limit=1&search=Page+set',
      last: '/api/v1/catalog?page=3&limit=1&search=Page+set',
      previous: '/api/v1/catalog?page=3&limit=1&search=Page+set',
      next: null,
    });

    const empty = await request(app.getHttpServer())
      .get('/api/v1/catalog?search=No+such+course&page=9&limit=1')
      .expect(200);
    expect(empty.body).toEqual({
      data: [],
      meta: { page: 9, limit: 1, totalPages: 0, totalItems: 0 },
      links: {
        self: '/api/v1/catalog?page=9&limit=1&search=No+such+course',
        first: '/api/v1/catalog?page=1&limit=1&search=No+such+course',
        last: '/api/v1/catalog?page=1&limit=1&search=No+such+course',
        previous: null,
        next: null,
      },
    });
  });

  it('treats !, percent, underscore, and backslash in a search as literal text', async () => {
    const title = 'Literal !%_\\ Catalog';
    const published = await createPublishedCourse(app, instructor, moderator, {
      title,
      description: null,
      lessons: [{ title: 'Literal lesson', order: 0 }],
      price: { amount: 100, currency: 'EUR' },
    });
    const query = new URLSearchParams({ search: '!%_\\', 'filter[currency]': 'EUR' });
    const response = await request(app.getHttpServer())
      .get(`/api/v1/catalog?${query.toString()}`)
      .expect(200);

    expect(response.body.data).toEqual([
      expect.objectContaining({ courseId: published.courseId, title }),
    ]);
  });

  it('preserves a literal question mark in a search and canonical link', async () => {
    const intended = await createPublishedCourse(app, instructor, moderator, {
      title: 'rare?needle catalog course',
      description: null,
      lessons: [{ title: 'Intended lesson', order: 0 }],
      price: { amount: 100, currency: 'USD' },
    });
    await createPublishedCourse(app, instructor, moderator, {
      title: 'rare prefix control course',
      description: null,
      lessons: [{ title: 'Control lesson', order: 0 }],
      price: { amount: 100, currency: 'USD' },
    });

    const response = await request(app.getHttpServer())
      .get('/api/v1/catalog?search=rare?needle')
      .expect(200);

    expect(response.body.data).toEqual([
      expect.objectContaining({ courseId: intended.courseId, title: 'rare?needle catalog course' }),
    ]);
    expect(response.body.links.self).toBe('/api/v1/catalog?page=1&limit=20&search=rare%3Fneedle');
  });

  it('rejects malformed percent-encoded UTF-8 in a search value', async () => {
    await request(app.getHttpServer())
      .get('/api/v1/catalog?search=x=%E0')
      .expect(400)
      .expect((response) => {
        expect(response.body).toEqual(
          expect.objectContaining({
            status: 400,
            code: 'validation_error',
          }),
        );
      });
  });

  it('orders equal publication timestamps by descending course id across page boundaries', async () => {
    const publishedAt = '2026-12-04T00:00:00.000Z';
    const lower = await seedInitialMarkerCourse(
      observer,
      plan,
      instructor.userId,
      moderator.userId,
      {
        courseId: '00000000-0000-4000-8000-000000000101',
        title: 'Equal timestamp catalog course',
        publishedAt,
      },
    );
    const higher = await seedInitialMarkerCourse(
      observer,
      plan,
      instructor.userId,
      moderator.userId,
      {
        courseId: '00000000-0000-4000-8000-000000000102',
        title: 'Equal timestamp catalog course',
        publishedAt,
      },
    );

    const first = await request(app.getHttpServer())
      .get('/api/v1/catalog?search=Equal+timestamp+catalog+course&limit=1')
      .expect(200);
    const second = await request(app.getHttpServer())
      .get('/api/v1/catalog?search=Equal+timestamp+catalog+course&limit=1&page=2')
      .expect(200);

    expect(first.body.data.map((item: PublicCatalogCourseResponse) => item.courseId)).toEqual([
      higher.courseId,
    ]);
    expect(second.body.data.map((item: PublicCatalogCourseResponse) => item.courseId)).toEqual([
      lower.courseId,
    ]);
  });

  it('fails closed for an affected restriction without event membership facts', async () => {
    const published = await createPublishedCourse(app, instructor, moderator, {
      title: 'Marker restriction without event facts',
      description: null,
      lessons: [{ title: 'Must not leak', order: 0 }],
      price: { amount: 100, currency: 'USD' },
    });
    await observer.query(
      `UPDATE "${plan.schemaName}".catalog_course_public_visibility_states
       SET restriction_scope = 'AFFECTED_LESSONS', restriction_reason = 'SIGNIFICANT_ERROR'
       WHERE course_id = $1`,
      [published.courseId],
    );

    await request(app.getHttpServer())
      .get('/api/v1/catalog?search=Marker+restriction+without+event+facts')
      .expect(200)
      .expect((response) => {
        expect(response.body.data).toEqual([]);
        expect(response.body.meta.totalItems).toBe(0);
      });
    await request(app.getHttpServer())
      .get(`/api/v1/catalog/${published.courseId}`)
      .expect(404)
      .expect((response) => expect(response.body.code).toBe('catalog_not_public'));
  });

  it('keeps a public page and its count in one snapshot while a moderator unlists a course', async () => {
    const published = await createPublishedCourse(app, instructor, moderator, {
      title: 'Snapshot race course',
      description: null,
      lessons: [{ title: 'Snapshot lesson', order: 0 }],
      price: { amount: 100, currency: 'USD' },
    });
    const source = app.get(DataSource);
    const controlledSource = source as unknown as ControlledDataSource;
    const originalCreateQueryRunner = controlledSource.createQueryRunner;
    const dataSelected = deferred();
    const continueReader = deferred();
    let blocked = false;
    let staleResponse: Promise<Response> | undefined;
    controlledSource.createQueryRunner = (mode) => {
      const runner = originalCreateQueryRunner.call(source, mode);
      const controlledRunner = runner as unknown as ControlledQueryRunner;
      const originalQuery = controlledRunner.query.bind(controlledRunner);
      controlledRunner.query = async (...args: QueryRunnerQueryArguments): Promise<unknown> => {
        const query = args[0];
        const result = await originalQuery(...args);
        if (!blocked && query.includes('distinctAlias') && query.includes('LIMIT')) {
          blocked = true;
          dataSelected.resolve();
          await continueReader.promise;
        }
        return result;
      };
      return runner;
    };

    try {
      staleResponse = request(app.getHttpServer())
        .get('/api/v1/catalog?search=Snapshot+race+course')
        .then((response) => response);
      await waitFor(
        dataSelected.promise,
        'Expected the public Catalog reader to select its bounded page.',
      );
      await changeVisibility(app, moderator, published.courseId, {
        action: 'UNLIST',
        expectedCourseVersion: published.courseVersion,
      }).expect(200);
      continueReader.resolve();

      const stale = await staleResponse;
      expect(stale.status).toBe(200);
      expect(stale.body.meta.totalItems).toBe(1);
      expect(stale.body.data).toEqual([expect.objectContaining({ courseId: published.courseId })]);
    } finally {
      continueReader.resolve();
      await staleResponse?.catch(() => undefined);
      controlledSource.createQueryRunner = originalCreateQueryRunner;
    }

    await request(app.getHttpServer())
      .get('/api/v1/catalog?search=Snapshot+race+course')
      .expect(200)
      .expect((response) => {
        expect(response.body.meta.totalItems).toBe(0);
        expect(response.body.data).toEqual([]);
      });
  });

  it.each([
    'page=0',
    'page=01',
    'page=9007199254740992',
    'limit=0',
    'limit=51',
    'filter%5BpriceMin%5D=-1',
    'filter%5BpriceMin%5D=30&filter%5BpriceMax%5D=20',
    'filter%5Bcurrency%5D=usd',
    'sort=publishedAt%3AASC',
    'select=title%2CcourseId',
    'page=1&page=1',
    'filter%5Bunknown%5D=value',
    'priceMin=100',
  ])('rejects invalid query form %s without falling back to a public default', async (query) => {
    const response = await request(app.getHttpServer()).get(`/api/v1/catalog?${query}`).expect(400);
    expect(response.body).toEqual(
      expect.objectContaining({
        status: 400,
        code: 'validation_error',
      }),
    );
  });

  it('keeps a positive safe page valid when it is far beyond an empty result set', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/catalog?search=No+such+course&page=9007199254740991&limit=50')
      .expect(200);

    expect(response.body.meta).toEqual({
      page: 9007199254740991,
      limit: 50,
      totalPages: 0,
      totalItems: 0,
    });
    expect(response.body.links.previous).toBeNull();
    expect(response.body.links.next).toBeNull();
  });

  it('documents the anonymous Catalog list and detail routes', async () => {
    const document = await request(app.getHttpServer()).get('/api/v1/docs-json').expect(200);
    const paths = document.body.paths;
    const list = paths['/api/v1/catalog']?.get;
    const detail = paths['/api/v1/catalog/{courseId}']?.get;
    expect(list).toEqual(expect.any(Object));
    expect(detail).toEqual(expect.any(Object));
    expect(list.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'filter', style: 'deepObject', explode: true }),
        expect.objectContaining({
          name: 'sort',
          schema: { type: 'string', enum: ['publishedAt:DESC'] },
        }),
        expect.objectContaining({
          name: 'select',
          schema: { type: 'string', enum: ['courseId,title,summary,price,publishedAt,curriculum'] },
        }),
      ]),
    );

    const schemas = document.body.components.schemas;
    const listSchema = resolveResponseSchema(schemas, list.responses['200']);
    const detailSchema = resolveResponseSchema(schemas, detail.responses['200']);
    expect(listSchema.properties).toEqual(
      expect.objectContaining({
        data: expect.objectContaining({ type: 'array' }),
        meta: expect.any(Object),
        links: expect.any(Object),
      }),
    );
    expect(detailSchema.properties).toEqual(expect.objectContaining({ data: expect.any(Object) }));

    const item = schemas.PublicCatalogItemDto;
    expect(item.properties).toEqual(
      expect.objectContaining({
        courseId: expect.objectContaining({ format: 'uuid' }),
        summary: expect.objectContaining({ type: 'string', nullable: true }),
        price: expect.any(Object),
        publishedAt: expect.objectContaining({ format: 'date-time' }),
        curriculum: expect.objectContaining({ type: 'array' }),
      }),
    );
    expect(schemas.PublicCatalogPriceDto.properties.amount.type).toBe('integer');
    expect(schemas.PublicCatalogCurriculumItemDto.properties.order.type).toBe('integer');
    expect(schemas.PublicCatalogMetaDto.properties).toEqual(
      expect.objectContaining({
        page: expect.objectContaining({ type: 'integer' }),
        limit: expect.objectContaining({ type: 'integer' }),
        totalPages: expect.objectContaining({ type: 'integer' }),
        totalItems: expect.objectContaining({ type: 'integer' }),
      }),
    );
    expect(schemas.PublicCatalogLinksDto.properties.previous).toEqual(
      expect.objectContaining({ type: 'string', nullable: true }),
    );
    expect(schemas.PublicCatalogLinksDto.properties.next).toEqual(
      expect.objectContaining({ type: 'string', nullable: true }),
    );
  });

  it('fails closed for a legal accepted history without listing or visibility confirmation', async () => {
    const courseId = await seedUnconfirmedAcceptedCourse(
      observer,
      plan,
      instructor.userId,
      moderator.userId,
    );

    await request(app.getHttpServer())
      .get('/api/v1/catalog?search=Unconfirmed+catalog+course')
      .expect(200)
      .expect((response) => {
        expect(response.body.data).toEqual([]);
        expect(response.body.meta.totalItems).toBe(0);
      });
    await request(app.getHttpServer())
      .get(`/api/v1/catalog/${courseId}`)
      .expect(404)
      .expect((response) => expect(response.body.code).toBe('catalog_not_public'));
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
  await grantCapability(source, currentPlan, actor.userId, 'instructor');
  return { ...actor, csrfToken: await activeCsrf(application, actor.cookie) };
}

async function createModerator(
  application: INestApplication,
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
): Promise<AuthenticatedActor> {
  const actor = await createAuthenticatedUser(application, source, currentPlan);
  await grantCapability(source, currentPlan, actor.userId, 'content_moderator');
  return { ...actor, csrfToken: await activeCsrf(application, actor.cookie) };
}

async function createAuthenticatedUser(
  application: INestApplication,
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
): Promise<AuthenticatedActor> {
  const email = `public-catalog-${randomBytes(8).toString('hex')}@example.test`;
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

async function grantCapability(
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
  userId: string,
  capability: CatalogCapability,
): Promise<void> {
  await source.query(
    `INSERT INTO "${currentPlan.schemaName}".identity_access_capabilities (user_id, capability, active)
     VALUES ($1, $2, true)`,
    [userId, capability],
  );
}

async function createPublishedCourse(
  application: INestApplication,
  instructor: AuthenticatedActor,
  moderator: AuthenticatedActor,
  input: PublishedCourseInput,
): Promise<PublishedCourse> {
  const creation = await request(application.getHttpServer())
    .post('/api/v1/courses')
    .set('Origin', ORIGIN)
    .set('Cookie', instructor.cookie)
    .set('X-CSRF-Token', instructor.csrfToken)
    .send({
      title: input.title,
      description: input.description,
      price: input.price,
      lessons: input.lessons.map((lesson) => ({
        ...lesson,
        contentProvenanceId: null,
      })),
    })
    .expect(201);
  const courseId = creation.body.data?.courseId;
  const courseVersion = creation.body.data?.courseVersion;
  const revisionId = creation.body.data?.currentInitialCandidateId;
  if (
    typeof courseId !== 'string' ||
    typeof courseVersion !== 'number' ||
    typeof revisionId !== 'string'
  ) {
    throw new Error('Expected initial Catalog identifiers.');
  }

  await request(application.getHttpServer())
    .post(`/api/v1/courses/${courseId}/revisions/${revisionId}/submit`)
    .set('Origin', ORIGIN)
    .set('Cookie', instructor.cookie)
    .set('X-CSRF-Token', instructor.csrfToken)
    .send({})
    .expect(200);
  await request(application.getHttpServer())
    .post(`/api/v1/moderation/courses/${courseId}/revisions/${revisionId}/review`)
    .set('Origin', ORIGIN)
    .set('Cookie', moderator.cookie)
    .set('X-CSRF-Token', moderator.csrfToken)
    .send({ decision: 'ACCEPT' })
    .expect(200);
  await request(application.getHttpServer())
    .post(`/api/v1/moderation/courses/${courseId}/revisions/${revisionId}/publish`)
    .set('Origin', ORIGIN)
    .set('Cookie', moderator.cookie)
    .set('X-CSRF-Token', moderator.csrfToken)
    .send({ expectedCourseVersion: courseVersion })
    .expect(200);
  return { courseId, courseVersion: courseVersion + 1, revisionId };
}

function changeVisibility(
  application: INestApplication,
  moderator: AuthenticatedActor,
  courseId: string,
  input: PublicVisibilityInput,
): Test {
  return request(application.getHttpServer())
    .post(`/api/v1/moderation/courses/${courseId}/public-visibility`)
    .set('Origin', ORIGIN)
    .set('Cookie', moderator.cookie)
    .set('X-CSRF-Token', moderator.csrfToken)
    .send(input);
}

async function currentStableLessonId(
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
  courseId: string,
  order: number,
): Promise<string> {
  const rows = await source.query(
    `SELECT lesson.stable_lesson_id
     FROM "${currentPlan.schemaName}".catalog_course_revision_lessons AS lesson
     INNER JOIN "${currentPlan.schemaName}".catalog_courses AS course
       ON course.current_published_revision_id = lesson.course_revision_id
     WHERE course.id = $1 AND lesson.lesson_order = $2`,
    [courseId, order],
  );
  const stableLessonId = rows[0]?.stable_lesson_id;
  if (typeof stableLessonId !== 'string') throw new Error('Expected immutable lesson identity.');
  return stableLessonId;
}

async function seedUnconfirmedAcceptedCourse(
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
  ownerId: string,
  moderatorId: string,
): Promise<string> {
  const courseId = randomUUID();
  const revisionId = randomUUID();
  const lessonId = randomUUID();
  await source.transaction(async (manager) => {
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_courses
       (id, owner_id, current_initial_candidate_id, current_published_revision_id, course_version)
       VALUES ($1, $2, NULL, NULL, 0)`,
      [courseId, ownerId],
    );
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_course_revisions
       (id, course_id, revision_number, initial_generation, kind, lifecycle, title, description, price_amount, price_currency)
       VALUES ($1, $2, 1, 1, 'INITIAL', 'DRAFT', 'Unconfirmed catalog course', NULL, 100, 'USD')`,
      [revisionId, courseId],
    );
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_course_revision_lessons
       (id, course_revision_id, stable_lesson_id, title, lesson_order, content_provenance_id)
       VALUES ($1, $2, $3, 'Unconfirmed lesson', 0, NULL)`,
      [randomUUID(), revisionId, lessonId],
    );
    await manager.query(
      `UPDATE "${currentPlan.schemaName}".catalog_course_revisions
       SET lifecycle = 'ACCEPTED', reviewed_by_id = $1, reviewed_at = clock_timestamp(),
           resolved_classification = 'MINOR', reviewed_course_version = 0
       WHERE id = $2`,
      [moderatorId, revisionId],
    );
    await manager.query(
      `UPDATE "${currentPlan.schemaName}".catalog_courses
       SET current_published_revision_id = $2, course_version = 1
       WHERE id = $1`,
      [courseId, revisionId],
    );
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_course_publication_history
       (course_id, published_revision_id, previous_published_revision_id, published_by_id, course_version)
       VALUES ($1, $2, NULL, $3, 1)`,
      [courseId, revisionId, moderatorId],
    );
  });
  return courseId;
}

async function seedInitialMarkerCourse(
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
  ownerId: string,
  moderatorId: string,
  input: InitialMarkerCourseInput,
): Promise<{ readonly courseId: string }> {
  const revisionId = randomUUID();
  const historyId = randomUUID();
  await source.transaction(async (manager) => {
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_courses
       (id, owner_id, current_initial_candidate_id, current_published_revision_id, course_version)
       VALUES ($1, $2, NULL, NULL, 0)`,
      [input.courseId, ownerId],
    );
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_course_revisions
       (id, course_id, revision_number, initial_generation, kind, lifecycle, title, description, price_amount, price_currency)
       VALUES ($1, $2, 1, 1, 'INITIAL', 'DRAFT', $3, NULL, 100, 'USD')`,
      [revisionId, input.courseId, input.title],
    );
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_course_revision_lessons
       (id, course_revision_id, stable_lesson_id, title, lesson_order, content_provenance_id)
       VALUES ($1, $2, $3, 'Tie lesson', 0, NULL)`,
      [randomUUID(), revisionId, randomUUID()],
    );
    await manager.query(
      `UPDATE "${currentPlan.schemaName}".catalog_course_revisions
       SET lifecycle = 'ACCEPTED', reviewed_by_id = $1, reviewed_at = clock_timestamp(),
           resolved_classification = 'MINOR', reviewed_course_version = 0
       WHERE id = $2`,
      [moderatorId, revisionId],
    );
    await manager.query(
      `UPDATE "${currentPlan.schemaName}".catalog_courses
       SET current_published_revision_id = $2, course_version = 1
       WHERE id = $1`,
      [input.courseId, revisionId],
    );
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_course_publication_history
       (id, course_id, published_revision_id, previous_published_revision_id, published_by_id, course_version, published_at)
       VALUES ($1, $2, $3, NULL, $4, 1, $5::timestamptz)`,
      [historyId, input.courseId, revisionId, moderatorId, input.publishedAt],
    );
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_course_public_listings
       (course_id, publication_history_id) VALUES ($1, $2)`,
      [input.courseId, historyId],
    );
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_course_public_visibility_states
       (course_id, listing_state, listing_reason, restriction_scope, restriction_reason,
        marker_history_id, source_kind, course_version)
       VALUES ($1, 'LISTED', 'NONE', 'NONE', 'NONE', $2, 'INITIAL_MARKER', 1)`,
      [input.courseId, historyId],
    );
  });
  return { courseId: input.courseId };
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
  schemas: Record<string, unknown>,
  response: Record<string, unknown>,
): Record<string, unknown> {
  const content = response.content;
  if (typeof content !== 'object' || content === null || Array.isArray(content)) {
    throw new Error('Expected an OpenAPI JSON response content object.');
  }
  const json = (content as Record<string, unknown>)['application/json'];
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    throw new Error('Expected an OpenAPI JSON response content schema.');
  }
  const schema = (json as Record<string, unknown>).schema;
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
    throw new Error('Expected an OpenAPI JSON response schema.');
  }
  const ref = (schema as Record<string, unknown>).$ref;
  if (typeof ref !== 'string' || !ref.startsWith('#/components/schemas/')) {
    throw new Error('Expected a component response schema reference.');
  }
  const component = schemas[ref.slice('#/components/schemas/'.length)];
  if (typeof component !== 'object' || component === null || Array.isArray(component)) {
    throw new Error('Expected documented response component.');
  }
  return component as Record<string, unknown>;
}

function deferred(): Deferred {
  let resolvePromise: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });
  if (resolvePromise === undefined) throw new Error('Expected deferred resolver.');
  return { promise, resolve: resolvePromise };
}

async function waitFor(signal: Promise<void>, message: string): Promise<void> {
  let timeoutId: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(() => reject(new Error(message)), 5_000);
  });
  try {
    await Promise.race([signal, timeout]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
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
