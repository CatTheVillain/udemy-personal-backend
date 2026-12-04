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

interface InitialCourseResponse {
  readonly courseId: string;
  readonly courseVersion: number;
  readonly currentInitialCandidateId: string;
}

interface PublicVisibilityRequest {
  readonly action: PublicVisibilityAction;
  readonly expectedCourseVersion: number;
  readonly reason?: 'SIGNIFICANT_ERROR' | 'DANGEROUS_OR_RIGHTS';
  readonly affectedStableLessonIds?: readonly string[];
}

type Capability = 'administrator' | 'content_moderator' | 'instructor';

type PublicVisibilityAction =
  | 'UNLIST'
  | 'RELIST'
  | 'RESTRICT_WHOLE_COURSE'
  | 'RESTRICT_AFFECTED_LESSONS'
  | 'RESTORE_RESTRICTION';

type PublicListingState = 'LISTED' | 'UNLISTED';
type PublicRestrictionScope = 'NONE' | 'WHOLE_COURSE' | 'AFFECTED_LESSONS';
type PublicListingReason = 'NONE' | 'OUTDATED';
type PublicRestrictionReason = 'NONE' | 'SIGNIFICANT_ERROR' | 'DANGEROUS_OR_RIGHTS';

interface ObservedLockRow {
  readonly blocked_by_locker?: unknown;
}

interface PublishedStableLessonRow {
  readonly stable_lesson_id: string;
}

let activeObserver: DataSource;
let activePlan: IsolatedPostgresPlan;

describe('Catalog initial moderation HTTP', () => {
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
    activeObserver = observer;
    activePlan = plan;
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

  it('C3 submits the current initial DRAFT for its instructor', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);

    const response = await request(app.getHttpServer())
      .post(`/api/v1/courses/${draft.courseId}/revisions/${draft.currentInitialCandidateId}/submit`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({})
      .expect(200);

    expect(response.body.data).toEqual(
      expect.objectContaining({
        courseId: draft.courseId,
        revisionId: draft.currentInitialCandidateId,
        lifecycle: 'SUBMITTED',
      }),
    );
  });

  it('C3 rejects a non-empty body without advancing the current initial DRAFT', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);

    await request(app.getHttpServer())
      .post(`/api/v1/courses/${draft.courseId}/revisions/${draft.currentInitialCandidateId}/submit`)
      .set('Origin', ORIGIN)
      .set('Cookie', instructor.cookie)
      .set('X-CSRF-Token', instructor.csrfToken)
      .send({ lifecycle: 'ACCEPTED' })
      .expect(400);

    await expectRevisionLifecycle(draft.currentInitialCandidateId, 'DRAFT');
  });

  it('documents C3 empty-body, C4 review, and C5 expected-version request schemas', async () => {
    const document = await request(app.getHttpServer()).get('/api/v1/docs-json').expect(200);
    const paths = readRecord(document.body, 'paths');
    const submit = readRecord(paths, '/api/v1/courses/{courseId}/revisions/{revisionId}/submit');
    const review = readRecord(
      paths,
      '/api/v1/moderation/courses/{courseId}/revisions/{revisionId}/review',
    );
    const publish = readRecord(
      paths,
      '/api/v1/moderation/courses/{courseId}/revisions/{revisionId}/publish',
    );

    expect(readRequestSchema(readRecord(submit, 'post'))).toEqual({
      type: 'object',
      additionalProperties: false,
      maxProperties: 0,
    });
    const reviewSchema = readRequestSchema(readRecord(review, 'post'));
    expect(resolveRequestSchema(document.body, reviewSchema)).toMatchObject({
      type: 'object',
      required: ['decision'],
      additionalProperties: false,
      properties: {
        decision: { type: 'string', enum: ['ACCEPT', 'RETURN'] },
        resolvedClassification: { type: 'string', nullable: true, maxLength: 64 },
        reason: { type: 'string', nullable: true, maxLength: 5000 },
      },
    });
    const publishSchema = readRequestSchema(readRecord(publish, 'post'));
    expect(resolveRequestSchema(document.body, publishSchema)).toEqual({
      type: 'object',
      required: ['expectedCourseVersion'],
      additionalProperties: false,
      properties: {
        expectedCourseVersion: { type: 'integer', minimum: 0, maximum: 2147483647 },
      },
    });

    const reviewResponseSchema = resolveRequestSchema(
      document.body,
      readResponseSchema(readRecord(review, 'post'), '200'),
    );
    const lifecycleSchema = resolveRequestSchema(
      document.body,
      readRecord(readRecord(reviewResponseSchema, 'properties'), 'data'),
    );
    const lifecycleProperties = readRecord(lifecycleSchema, 'properties');
    expect(lifecycleProperties.submittedAt).toEqual({
      type: 'string',
      format: 'date-time',
      nullable: true,
    });
    expect(lifecycleProperties.reviewedAt).toEqual({
      type: 'string',
      format: 'date-time',
      nullable: true,
    });
  });

  it('lets an active content_moderator unlist a marker-proven published Course', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);
    await submit(app, instructor, draft).expect(200);
    await review(app, moderator, draft, { decision: 'ACCEPT' }).expect(200);
    await request(app.getHttpServer())
      .post(
        `/api/v1/moderation/courses/${draft.courseId}/revisions/${draft.currentInitialCandidateId}/publish`,
      )
      .set('Origin', ORIGIN)
      .set('Cookie', moderator.cookie)
      .set('X-CSRF-Token', moderator.csrfToken)
      .send({ expectedCourseVersion: draft.courseVersion })
      .expect(200);

    const response = await request(app.getHttpServer())
      .post(`/api/v1/moderation/courses/${draft.courseId}/public-visibility`)
      .set('Origin', ORIGIN)
      .set('Cookie', moderator.cookie)
      .set('X-CSRF-Token', moderator.csrfToken)
      .send({ action: 'UNLIST', expectedCourseVersion: draft.courseVersion + 1 })
      .expect(200);

    expect(response.body).toEqual({
      data: {
        courseId: draft.courseId,
        courseVersion: draft.courseVersion + 2,
        listingState: 'UNLISTED',
        restrictionScope: 'NONE',
        action: 'UNLIST',
      },
    });
    await expectPublicVisibilityState(draft.courseId, {
      courseVersion: draft.courseVersion + 2,
      listingState: 'UNLISTED',
      listingReason: 'OUTDATED',
      restrictionScope: 'NONE',
      restrictionReason: 'NONE',
      sourceKind: 'MODERATION_EVENT',
    });
  });

  it('denies an authenticated administrator without content_moderator before visibility mutation', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const administrator = await createAdministrator(app, observer, plan);
    const draft = await createPublishedInitial(app, instructor, moderator);

    const response = await moderateVisibility(app, administrator, draft.courseId, {
      action: 'UNLIST',
      expectedCourseVersion: draft.courseVersion + 1,
    }).expect(403);

    expect(response.body.code).toBe('catalog_moderator_required');
    await expectPublicVisibilityEventCount(draft.courseId, 0);
    await expectCourseVersion(draft.courseId, draft.courseVersion + 1);
  });

  it('returns safe 404 for a missing Course and 409 for a legacy unconfirmed publication', async () => {
    const moderator = await createModerator(app, observer, plan);
    const missing = await moderateVisibility(
      app,
      moderator,
      '00000000-0000-4000-8000-000000000001',
      {
        action: 'UNLIST',
        expectedCourseVersion: 0,
      },
    ).expect(404);
    expect(missing.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(missing.body.code).toBe('course_not_found');

    const instructor = await createInstructor(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);
    await submit(app, instructor, draft).expect(200);
    await review(app, moderator, draft, { decision: 'ACCEPT' }).expect(200);
    await persistUnconfirmedPublication(draft, moderator.userId);
    const unconfirmed = await moderateVisibility(app, moderator, draft.courseId, {
      action: 'UNLIST',
      expectedCourseVersion: draft.courseVersion + 1,
    }).expect(409);
    expect(unconfirmed.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(unconfirmed.body.code).toBe('VISIBILITY_STATE_UNCONFIRMED');
  });

  it('applies the approved visibility transition matrix using exact public projection', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const draft = await createPublishedInitial(app, instructor, moderator);
    const stableLessonId = await readCurrentPublishedStableLessonId(draft.courseId);
    let expectedCourseVersion = draft.courseVersion + 1;

    await expectVisibilitySuccess(
      await moderateVisibility(app, moderator, draft.courseId, {
        action: 'RESTRICT_AFFECTED_LESSONS',
        expectedCourseVersion,
        reason: 'SIGNIFICANT_ERROR',
        affectedStableLessonIds: [stableLessonId],
      }).expect(200),
      draft.courseId,
      ++expectedCourseVersion,
      'LISTED',
      'AFFECTED_LESSONS',
      'RESTRICT_AFFECTED_LESSONS',
    );
    await expectVisibilitySuccess(
      await moderateVisibility(app, moderator, draft.courseId, {
        action: 'RESTORE_RESTRICTION',
        expectedCourseVersion,
      }).expect(200),
      draft.courseId,
      ++expectedCourseVersion,
      'LISTED',
      'NONE',
      'RESTORE_RESTRICTION',
    );
    await expectVisibilitySuccess(
      await moderateVisibility(app, moderator, draft.courseId, {
        action: 'RESTRICT_WHOLE_COURSE',
        expectedCourseVersion,
        reason: 'DANGEROUS_OR_RIGHTS',
      }).expect(200),
      draft.courseId,
      ++expectedCourseVersion,
      'LISTED',
      'WHOLE_COURSE',
      'RESTRICT_WHOLE_COURSE',
    );
    await expectVisibilitySuccess(
      await moderateVisibility(app, moderator, draft.courseId, {
        action: 'UNLIST',
        expectedCourseVersion,
      }).expect(200),
      draft.courseId,
      ++expectedCourseVersion,
      'UNLISTED',
      'WHOLE_COURSE',
      'UNLIST',
    );
    await expectVisibilitySuccess(
      await moderateVisibility(app, moderator, draft.courseId, {
        action: 'RELIST',
        expectedCourseVersion,
      }).expect(200),
      draft.courseId,
      ++expectedCourseVersion,
      'LISTED',
      'WHOLE_COURSE',
      'RELIST',
    );
    await expectPublicVisibilityEventCount(draft.courseId, 5);
  });

  it('gives stale Course version precedence over a newly created no-op', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const draft = await createPublishedInitial(app, instructor, moderator);
    const expectedCourseVersion = draft.courseVersion + 1;

    await moderateVisibility(app, moderator, draft.courseId, {
      action: 'UNLIST',
      expectedCourseVersion,
    }).expect(200);

    const stale = await moderateVisibility(app, moderator, draft.courseId, {
      action: 'UNLIST',
      expectedCourseVersion,
    }).expect(409);
    expect(stale.body.code).toBe('STALE_COURSE_VERSION');
    await expectPublicVisibilityEventCount(draft.courseId, 1);
    await expectCourseVersion(draft.courseId, expectedCourseVersion + 1);

    const noOp = await moderateVisibility(app, moderator, draft.courseId, {
      action: 'UNLIST',
      expectedCourseVersion: expectedCourseVersion + 1,
    }).expect(409);
    expect(noOp.body.code).toBe('VISIBILITY_NO_STATE_CHANGE');
    await expectPublicVisibilityEventCount(draft.courseId, 1);
    await expectCourseVersion(draft.courseId, expectedCourseVersion + 1);
  });

  it('rejects malformed and invalid affected-lesson requests before durable visibility mutation', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const draft = await createPublishedInitial(app, instructor, moderator);
    const expectedCourseVersion = draft.courseVersion + 1;
    const stableLessonId = await readCurrentPublishedStableLessonId(draft.courseId);

    const malformed = await moderateVisibility(app, moderator, draft.courseId, {
      action: 'UNLIST',
      expectedCourseVersion,
      reason: 'SIGNIFICANT_ERROR',
    }).expect(400);
    expect(malformed.body.code).toBe('validation_error');

    const duplicate = await moderateVisibility(app, moderator, draft.courseId, {
      action: 'RESTRICT_AFFECTED_LESSONS',
      expectedCourseVersion,
      reason: 'SIGNIFICANT_ERROR',
      affectedStableLessonIds: [stableLessonId, stableLessonId],
    }).expect(409);
    expect(duplicate.body.code).toBe('VISIBILITY_AFFECTED_LESSONS_INVALID');
    await expectPublicVisibilityEventCount(draft.courseId, 0);
    await expectCourseVersion(draft.courseId, expectedCourseVersion);
  });

  it('distinguishes action-payload shape errors from an empty affected set', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const draft = await createPublishedInitial(app, instructor, moderator);
    const expectedCourseVersion = draft.courseVersion + 1;

    const incompatible = await moderateVisibility(app, moderator, draft.courseId, {
      action: 'UNLIST',
      expectedCourseVersion,
      affectedStableLessonIds: [],
    }).expect(400);
    expect(incompatible.body.code).toBe('validation_error');

    const missingReason = await moderateVisibility(app, moderator, draft.courseId, {
      action: 'RESTRICT_WHOLE_COURSE',
      expectedCourseVersion,
    }).expect(400);
    expect(missingReason.body.code).toBe('validation_error');

    const nullAffected = await request(app.getHttpServer())
      .post(`/api/v1/moderation/courses/${draft.courseId}/public-visibility`)
      .set('Origin', ORIGIN)
      .set('Cookie', moderator.cookie)
      .set('X-CSRF-Token', moderator.csrfToken)
      .send({
        action: 'RESTRICT_AFFECTED_LESSONS',
        expectedCourseVersion,
        reason: 'SIGNIFICANT_ERROR',
        affectedStableLessonIds: null,
      })
      .expect(400);
    expect(nullAffected.body.code).toBe('validation_error');

    const emptySet = await moderateVisibility(app, moderator, draft.courseId, {
      action: 'RESTRICT_AFFECTED_LESSONS',
      expectedCourseVersion,
      reason: 'SIGNIFICANT_ERROR',
      affectedStableLessonIds: [],
    }).expect(409);
    expect(emptySet.body.code).toBe('VISIBILITY_AFFECTED_LESSONS_INVALID');
    await expectPublicVisibilityEventCount(draft.courseId, 0);
  });

  it('accepts uppercase stable UUID spelling but rejects case-equivalent affected duplicates', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const draft = await createPublishedInitial(app, instructor, moderator);
    const stableLessonId = await readCurrentPublishedStableLessonId(draft.courseId);
    const uppercaseStableLessonId = stableLessonId.toUpperCase();
    const expectedCourseVersion = draft.courseVersion + 1;

    await moderateVisibility(app, moderator, draft.courseId, {
      action: 'RESTRICT_AFFECTED_LESSONS',
      expectedCourseVersion,
      reason: 'SIGNIFICANT_ERROR',
      affectedStableLessonIds: [uppercaseStableLessonId],
    }).expect(200);

    const duplicate = await moderateVisibility(app, moderator, draft.courseId, {
      action: 'RESTRICT_AFFECTED_LESSONS',
      expectedCourseVersion: expectedCourseVersion + 1,
      reason: 'SIGNIFICANT_ERROR',
      affectedStableLessonIds: [stableLessonId, uppercaseStableLessonId],
    }).expect(409);
    expect(duplicate.body.code).toBe('VISIBILITY_AFFECTED_LESSONS_INVALID');
    await expectPublicVisibilityEventCount(draft.courseId, 1);
  });

  it('records a reason-only restriction change while rejecting the exact repeated state', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const draft = await createPublishedInitial(app, instructor, moderator);
    const firstVersion = draft.courseVersion + 1;

    await moderateVisibility(app, moderator, draft.courseId, {
      action: 'RESTRICT_WHOLE_COURSE',
      expectedCourseVersion: firstVersion,
      reason: 'SIGNIFICANT_ERROR',
    }).expect(200);
    const changedReason = await moderateVisibility(app, moderator, draft.courseId, {
      action: 'RESTRICT_WHOLE_COURSE',
      expectedCourseVersion: firstVersion + 1,
      reason: 'DANGEROUS_OR_RIGHTS',
    }).expect(200);
    expect(changedReason.body.data).toEqual({
      courseId: draft.courseId,
      courseVersion: firstVersion + 2,
      listingState: 'LISTED',
      restrictionScope: 'WHOLE_COURSE',
      action: 'RESTRICT_WHOLE_COURSE',
    });
    const repeated = await moderateVisibility(app, moderator, draft.courseId, {
      action: 'RESTRICT_WHOLE_COURSE',
      expectedCourseVersion: firstVersion + 2,
      reason: 'DANGEROUS_OR_RIGHTS',
    }).expect(409);
    expect(repeated.body.code).toBe('VISIBILITY_NO_STATE_CHANGE');
    await expectPublicVisibilityEventCount(draft.courseId, 2);
  });

  it('database guards make the immutable event and affected-member snapshot non-editable', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const draft = await createPublishedInitial(app, instructor, moderator);
    const stableLessonId = await readCurrentPublishedStableLessonId(draft.courseId);

    await moderateVisibility(app, moderator, draft.courseId, {
      action: 'RESTRICT_AFFECTED_LESSONS',
      expectedCourseVersion: draft.courseVersion + 1,
      reason: 'SIGNIFICANT_ERROR',
      affectedStableLessonIds: [stableLessonId],
    }).expect(200);

    const eventRows = await observer.query(
      `SELECT id FROM "${plan.schemaName}".catalog_course_public_visibility_events WHERE course_id = $1`,
      [draft.courseId],
    );
    const eventId = eventRows[0]?.id;
    if (typeof eventId !== 'string')
      throw new Error('Expected immutable visibility event identifier.');
    await expect(
      observer.query(
        `UPDATE "${plan.schemaName}".catalog_course_public_visibility_events
         SET action = 'UNLIST' WHERE id = $1`,
        [eventId],
      ),
    ).rejects.toMatchObject({ code: 'P0001' });
    await expect(
      observer.query(
        `DELETE FROM "${plan.schemaName}".catalog_course_public_visibility_event_affected_lessons
         WHERE event_id = $1`,
        [eventId],
      ),
    ).rejects.toMatchObject({ code: 'P0001' });
    const members = await observer.query(
      `SELECT stable_lesson_id FROM "${plan.schemaName}".catalog_course_public_visibility_event_affected_lessons
       WHERE event_id = $1`,
      [eventId],
    );
    expect(members).toEqual([{ stable_lesson_id: stableLessonId }]);
    await expect(
      observer.query(
        `DELETE FROM "${plan.schemaName}".catalog_course_public_listings WHERE course_id = $1`,
        [draft.courseId],
      ),
    ).rejects.toMatchObject({ code: 'P0001' });
  });

  it('rejects a committed visibility event whose declared affected snapshot is incomplete', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const draft = await createPublishedInitial(app, instructor, moderator);
    let failure: unknown;

    try {
      await observer.transaction(async (manager) => {
        await manager.query(
          `INSERT INTO "${plan.schemaName}".catalog_course_public_visibility_events (
             course_id, actor_id, action,
             before_listing_state, before_listing_reason, before_restriction_scope, before_restriction_reason,
             after_listing_state, after_listing_reason, after_restriction_scope, after_restriction_reason,
             expected_course_version, resulting_course_version, affected_lesson_count, restriction_reason
           ) VALUES (
             $1, $2, 'RESTRICT_AFFECTED_LESSONS',
             'LISTED', 'NONE', 'NONE', 'NONE',
             'LISTED', 'NONE', 'AFFECTED_LESSONS', 'SIGNIFICANT_ERROR',
             $3, $4, 1, 'SIGNIFICANT_ERROR'
           )`,
          [draft.courseId, moderator.userId, draft.courseVersion + 1, draft.courseVersion + 2],
        );
      });
    } catch (error: unknown) {
      failure = error;
    }

    expect(failure).toMatchObject({
      code: '23514',
      message: expect.stringContaining('catalog visibility event snapshot is incomplete'),
    });
    await expectPublicVisibilityEventCount(draft.courseId, 0);
  });

  it('commits a complete multi-lesson affected snapshot through the public moderation route', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const draft = await createPublishedInitialWithTwoLessons(app, instructor, moderator);
    const stableLessonIds = await readCurrentPublishedStableLessonIds(draft.courseId);
    expect(stableLessonIds).toHaveLength(2);

    await moderateVisibility(app, moderator, draft.courseId, {
      action: 'RESTRICT_AFFECTED_LESSONS',
      expectedCourseVersion: draft.courseVersion + 1,
      reason: 'SIGNIFICANT_ERROR',
      affectedStableLessonIds: stableLessonIds,
    }).expect(200);

    const members = await observer.query(
      `SELECT member.stable_lesson_id
       FROM "${plan.schemaName}".catalog_course_public_visibility_event_affected_lessons AS member
       INNER JOIN "${plan.schemaName}".catalog_course_public_visibility_events AS event
         ON event.id = member.event_id
       WHERE event.course_id = $1
       ORDER BY member.stable_lesson_id`,
      [draft.courseId],
    );
    expect(members.map((member: PublishedStableLessonRow) => member.stable_lesson_id)).toEqual(
      [...stableLessonIds].sort(),
    );
  });

  it('rolls back event, members, state, and Course version when the final state write fails', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const draft = await createPublishedInitial(app, instructor, moderator);
    const stableLessonId = await readCurrentPublishedStableLessonId(draft.courseId);
    const removeFault = await installVisibilityStateUpdateFailure();

    try {
      await moderateVisibility(app, moderator, draft.courseId, {
        action: 'RESTRICT_AFFECTED_LESSONS',
        expectedCourseVersion: draft.courseVersion + 1,
        reason: 'SIGNIFICANT_ERROR',
        affectedStableLessonIds: [stableLessonId],
      }).expect(500);
      await expectCourseVersion(draft.courseId, draft.courseVersion + 1);
      await expectPublicVisibilityState(draft.courseId, {
        courseVersion: draft.courseVersion + 1,
        listingState: 'LISTED',
        listingReason: 'NONE',
        restrictionScope: 'NONE',
        restrictionReason: 'NONE',
        sourceKind: 'INITIAL_MARKER',
      });
      await expectPublicVisibilityEventCount(draft.courseId, 0);
      const members = await observer.query(
        `SELECT COUNT(*)::integer AS count
         FROM "${plan.schemaName}".catalog_course_public_visibility_event_affected_lessons AS member
         INNER JOIN "${plan.schemaName}".catalog_course_public_visibility_events AS event
           ON event.id = member.event_id
         WHERE event.course_id = $1`,
        [draft.courseId],
      );
      expect(members).toEqual([{ count: 0 }]);
    } finally {
      await removeFault();
    }
  });

  it('documents the closed visibility request, safe 200 envelope, and public failures', async () => {
    const document = await request(app.getHttpServer()).get('/api/v1/docs-json').expect(200);
    const paths = readRecord(document.body, 'paths');
    const visibility = readRecord(paths, '/api/v1/moderation/courses/{courseId}/public-visibility');
    const operation = readRecord(visibility, 'post');
    const requestSchema = readRequestSchema(operation);
    const visibilitySchema = resolveRequestSchema(document.body, requestSchema);
    expect(visibilitySchema).not.toHaveProperty('discriminator');
    const actionSchemas = readRecordArray(visibilitySchema, 'oneOf');
    expect(actionSchemas).toHaveLength(5);
    const schemaFacts = actionSchemas.map((schema) => {
      const properties = readRecord(schema, 'properties');
      const actionValues = readStringArray(readRecord(properties, 'action'), 'enum');
      if (actionValues.length !== 1)
        throw new Error('Expected exactly one visibility action per schema.');
      return {
        action: actionValues[0],
        additionalProperties: schema.additionalProperties,
        propertyNames: Object.keys(properties).sort(),
        required: [...readStringArray(schema, 'required')].sort(),
      };
    });
    expect(schemaFacts).toEqual(
      expect.arrayContaining([
        {
          action: 'UNLIST',
          additionalProperties: false,
          propertyNames: ['action', 'expectedCourseVersion'],
          required: ['action', 'expectedCourseVersion'],
        },
        {
          action: 'RELIST',
          additionalProperties: false,
          propertyNames: ['action', 'expectedCourseVersion'],
          required: ['action', 'expectedCourseVersion'],
        },
        {
          action: 'RESTORE_RESTRICTION',
          additionalProperties: false,
          propertyNames: ['action', 'expectedCourseVersion'],
          required: ['action', 'expectedCourseVersion'],
        },
        {
          action: 'RESTRICT_WHOLE_COURSE',
          additionalProperties: false,
          propertyNames: ['action', 'expectedCourseVersion', 'reason'],
          required: ['action', 'expectedCourseVersion', 'reason'],
        },
        {
          action: 'RESTRICT_AFFECTED_LESSONS',
          additionalProperties: false,
          propertyNames: ['action', 'affectedStableLessonIds', 'expectedCourseVersion', 'reason'],
          required: ['action', 'affectedStableLessonIds', 'expectedCourseVersion', 'reason'],
        },
      ]),
    );
    expect(new Set(schemaFacts.map((fact) => fact.action)).size).toBe(5);
    const affectedLessons = readRecord(
      readRecord(
        actionSchemas.find(
          (schema) =>
            readStringArray(readRecord(readRecord(schema, 'properties'), 'action'), 'enum')[0] ===
            'RESTRICT_AFFECTED_LESSONS',
        ) ?? {},
        'properties',
      ),
      'affectedStableLessonIds',
    );
    const affectedLessonItems = readRecord(affectedLessons, 'items');
    expect(affectedLessons).toMatchObject({
      minItems: 1,
      uniqueItems: true,
      description: expect.stringContaining('case-insensitive'),
    });
    expect(affectedLessonItems).toMatchObject({
      type: 'string',
      format: 'uuid',
      description: expect.stringContaining('UUID v4'),
    });
    const uuidV4Pattern = affectedLessonItems.pattern;
    if (typeof uuidV4Pattern !== 'string')
      throw new Error('Expected a UUIDv4 documentation pattern.');
    const documentedUuidV4 = new RegExp(uuidV4Pattern);
    expect(documentedUuidV4.test('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
    expect(documentedUuidV4.test('550E8400-E29B-41D4-A716-446655440000')).toBe(true);
    expect(documentedUuidV4.test('550e8400-e29b-11d4-a716-446655440000')).toBe(false);
    expect(documentedUuidV4.test('not-a-uuid')).toBe(false);
    const responseSchema = resolveRequestSchema(
      document.body,
      readResponseSchema(operation, '200'),
    );
    const dataSchema = resolveRequestSchema(
      document.body,
      readRecord(readRecord(responseSchema, 'properties'), 'data'),
    );
    const responseProperties = readRecord(dataSchema, 'properties');
    expect(Object.keys(responseProperties).sort()).toEqual([
      'action',
      'courseId',
      'courseVersion',
      'listingState',
      'restrictionScope',
    ]);
    expect(readRecord(responseProperties, 'courseVersion')).toEqual({
      type: 'integer',
      minimum: 0,
    });
    const responses = readRecord(operation, 'responses');
    expect(Object.keys(responses)).toEqual(expect.arrayContaining(['400', '403', '404', '409']));
  });

  it('C4 lets a distinct content_moderator accept a submitted revision and defaults classification', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);
    await submit(app, instructor, draft).expect(200);

    const response = await review(app, moderator, draft, { decision: 'ACCEPT' }).expect(200);

    expect(response.body.data).toEqual(
      expect.objectContaining({
        courseId: draft.courseId,
        revisionId: draft.currentInitialCandidateId,
        lifecycle: 'ACCEPTED',
      }),
    );
    const revisions = await observer.query(
      `SELECT lifecycle, reviewed_by_id, resolved_classification, reviewed_course_version,
              reviewed_source_revision_id, review_reason
       FROM "${plan.schemaName}".catalog_course_revisions WHERE id = $1`,
      [draft.currentInitialCandidateId],
    );
    expect(revisions).toEqual([
      expect.objectContaining({
        lifecycle: 'ACCEPTED',
        reviewed_by_id: moderator.userId,
        resolved_classification: 'SUBSTANTIAL',
        reviewed_course_version: draft.courseVersion,
        reviewed_source_revision_id: null,
        review_reason: null,
      }),
    ]);
    await expectPublicationUntouched(draft);
  });

  it('C4 allows a moderator to return but never accepts self-review', async () => {
    const selfReviewer = await createModerator(app, observer, plan);
    const independentModerator = await createModerator(app, observer, plan);
    const draft = await createOwnedSubmittedCandidate(observer, plan, selfReviewer.userId);

    await review(app, selfReviewer, draft, { decision: 'ACCEPT' }).expect(403);
    await expectRevisionLifecycle(draft.currentInitialCandidateId, 'SUBMITTED');
    await review(app, independentModerator, draft, {
      decision: 'RETURN',
      reason: 'Please clarify the lesson sequence.',
      resolvedClassification: 'MINOR',
    }).expect(200);
    const revisions = await observer.query(
      `SELECT lifecycle, reviewed_by_id, resolved_classification, review_reason
       FROM "${plan.schemaName}".catalog_course_revisions WHERE id = $1`,
      [draft.currentInitialCandidateId],
    );
    expect(revisions).toEqual([
      expect.objectContaining({
        lifecycle: 'RETURNED',
        reviewed_by_id: independentModerator.userId,
        resolved_classification: null,
        review_reason: 'Please clarify the lesson sequence.',
      }),
    ]);
    await expectPublicationUntouched(draft);
  });

  it('C4 rejects structurally invalid review classification without changing a submitted revision', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);
    await submit(app, instructor, draft).expect(200);

    await review(app, moderator, draft, {
      decision: 'ACCEPT',
      resolvedClassification: ['MINOR'],
    }).expect(400);
    await expectRevisionLifecycle(draft.currentInitialCandidateId, 'SUBMITTED');
    await expectPublicationUntouched(draft);
  });

  it('C4 turns a malformed decision into validation_error before any domain transition', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);

    const response = await review(app, moderator, draft, { decision: 7 }).expect(400);

    expect(response.body.code).toBe('validation_error');
    await expectRevisionLifecycle(draft.currentInitialCandidateId, 'DRAFT');
    await expectPublicationUntouched(draft);
  });

  it('C4 denies a submitted revision to an actor without content_moderator and leaves it unchanged', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const nonModerator = await createAuthenticatedUser(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);
    await submit(app, instructor, draft).expect(200);

    await review(app, nonModerator, draft, { decision: 'ACCEPT' }).expect(403);
    await expectRevisionLifecycle(draft.currentInitialCandidateId, 'SUBMITTED');
    await expectPublicationUntouched(draft);
  });

  it('C3 submit wins over C2 replacement when both wait on the same observed Course lock', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);
    const secondApplication = await createCatalogApplication();
    const locker = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await locker.initialize();
    const runner = locker.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    const lockerBackendPid = await databaseBackendPid(runner);
    let transactionClosed = false;
    let submitResponse: Promise<Response> | undefined;
    let replaceResponse: Promise<Response> | undefined;

    try {
      await lockCourse(runner, draft.courseId);
      submitResponse = dispatchSubmit(app, instructor, draft);
      await waitForObservedCatalogLocks(observer, lockerBackendPid, 1);
      replaceResponse = dispatchReplacement(secondApplication, instructor, draft);
      await waitForObservedCatalogLocks(observer, lockerBackendPid, 2);
      await runner.commitTransaction();
      transactionClosed = true;

      const [submitted, replaced] = await Promise.all([submitResponse, replaceResponse]);
      expect(submitted.status).toBe(200);
      expect(replaced.status).toBe(409);
      await expectRevisionLifecycle(draft.currentInitialCandidateId, 'SUBMITTED');
      await expectPublicationUntouched(draft);
    } finally {
      if (!transactionClosed) await runner.rollbackTransaction();
      await runner.release();
      await locker.destroy();
      await Promise.allSettled([submitResponse, replaceResponse].filter(isResponsePromise));
      await secondApplication.close();
    }
  });

  it('C2 replacement wins over C3 submit when both wait on the same observed Course lock', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);
    const secondApplication = await createCatalogApplication();
    const locker = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await locker.initialize();
    const runner = locker.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    const lockerBackendPid = await databaseBackendPid(runner);
    let transactionClosed = false;
    let replaceResponse: Promise<Response> | undefined;
    let submitResponse: Promise<Response> | undefined;

    try {
      await lockCourse(runner, draft.courseId);
      replaceResponse = dispatchReplacement(app, instructor, draft);
      await waitForObservedCatalogLocks(observer, lockerBackendPid, 1);
      submitResponse = dispatchSubmit(secondApplication, instructor, draft);
      await waitForObservedCatalogLocks(observer, lockerBackendPid, 2);
      await runner.commitTransaction();
      transactionClosed = true;

      const [replaced, submitted] = await Promise.all([replaceResponse, submitResponse]);
      expect(replaced.status).toBe(201);
      expect(submitted.status).toBe(409);
      await expectRevisionLifecycle(draft.currentInitialCandidateId, 'SUPERSEDED');
    } finally {
      if (!transactionClosed) await runner.rollbackTransaction();
      await runner.release();
      await locker.destroy();
      await Promise.allSettled([replaceResponse, submitResponse].filter(isResponsePromise));
      await secondApplication.close();
    }
  });

  it('C3 denies a command after its instructor capability is revoked behind an observed real lock wait', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);
    const locker = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await locker.initialize();
    const runner = locker.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    const lockerBackendPid = await databaseBackendPid(runner);
    let transactionClosed = false;
    let submitted: Promise<Response> | undefined;

    try {
      await lockCapability(runner, instructor.userId, 'instructor');
      submitted = dispatchSubmit(app, instructor, draft);
      await waitForObservedCatalogLocks(observer, lockerBackendPid, 1);
      await revokeCapability(runner, instructor.userId, 'instructor');
      await runner.commitTransaction();
      transactionClosed = true;

      expect((await submitted).status).toBe(403);
      await expectRevisionLifecycle(draft.currentInitialCandidateId, 'DRAFT');
      await expectPublicationUntouched(draft);
    } finally {
      if (!transactionClosed) await runner.rollbackTransaction();
      await runner.release();
      await locker.destroy();
      await Promise.allSettled([submitted].filter(isResponsePromise));
    }
  });

  it('C4 denies review after content_moderator revocation behind an observed real lock wait', async () => {
    const instructor = await createInstructor(app, observer, plan);
    const moderator = await createModerator(app, observer, plan);
    const draft = await createInitialCourse(app, instructor);
    await submit(app, instructor, draft).expect(200);
    const locker = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await locker.initialize();
    const runner = locker.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    const lockerBackendPid = await databaseBackendPid(runner);
    let transactionClosed = false;
    let reviewed: Promise<Response> | undefined;

    try {
      await lockCapability(runner, moderator.userId, 'content_moderator');
      reviewed = dispatchReview(app, moderator, draft, { decision: 'ACCEPT' });
      await waitForObservedCatalogLocks(observer, lockerBackendPid, 1);
      await revokeCapability(runner, moderator.userId, 'content_moderator');
      await runner.commitTransaction();
      transactionClosed = true;

      if (reviewed === undefined) throw new Error('Expected dispatched review.');
      expect((await reviewed).status).toBe(403);
      await expectRevisionLifecycle(draft.currentInitialCandidateId, 'SUBMITTED');
      await expectPublicationUntouched(draft);
    } finally {
      if (!transactionClosed) await runner.rollbackTransaction();
      await runner.release();
      await locker.destroy();
      await Promise.allSettled([reviewed].filter(isResponsePromise));
    }
  });
});

async function createInstructor(
  application: INestApplication,
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
): Promise<AuthenticatedActor> {
  const actor = await createAuthenticatedUser(application, source, currentPlan);
  await grantCapability(source, currentPlan, actor.userId, 'instructor');
  return { ...actor, csrfToken: await activeCsrf(application, actor.cookie) };
}

async function createOwnedSubmittedCandidate(
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
  ownerId: string,
): Promise<InitialCourseResponse> {
  const courseRows = await source.query(
    `INSERT INTO "${currentPlan.schemaName}".catalog_courses (owner_id)
     VALUES ($1) RETURNING id, course_version`,
    [ownerId],
  );
  const courseId = courseRows[0]?.id;
  const courseVersion = courseRows[0]?.course_version;
  if (typeof courseId !== 'string' || typeof courseVersion !== 'number') {
    throw new Error('Expected owned course fixture.');
  }
  const revisionRows = await source.query(
    `INSERT INTO "${currentPlan.schemaName}".catalog_course_revisions
     (course_id, revision_number, initial_generation, kind, lifecycle, title, price_amount, price_currency,
      submitted_by_id, submitted_at)
     VALUES ($1, 1, 1, 'INITIAL', 'SUBMITTED', 'Self-review candidate', 0, 'USD', $2, NOW())
     RETURNING id`,
    [courseId, ownerId],
  );
  const revisionId = revisionRows[0]?.id;
  if (typeof revisionId !== 'string') throw new Error('Expected owned submitted revision fixture.');
  await source.query(
    `UPDATE "${currentPlan.schemaName}".catalog_courses SET current_initial_candidate_id = $1 WHERE id = $2`,
    [revisionId, courseId],
  );
  return { courseId, courseVersion, currentInitialCandidateId: revisionId };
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

async function createAdministrator(
  application: INestApplication,
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
): Promise<AuthenticatedActor> {
  const actor = await createAuthenticatedUser(application, source, currentPlan);
  await grantCapability(source, currentPlan, actor.userId, 'administrator');
  return { ...actor, csrfToken: await activeCsrf(application, actor.cookie) };
}

async function createCatalogApplication(): Promise<INestApplication> {
  const application = await NestFactory.create(AppModule, { abortOnError: false, logger: false });
  configureApplication(application);
  await application.init();
  return application;
}

async function grantCapability(
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
  userId: string,
  capability: Capability,
): Promise<void> {
  await source.query(
    `INSERT INTO "${currentPlan.schemaName}".identity_access_capabilities (user_id, capability, active)
     VALUES ($1, $2, true)`,
    [userId, capability],
  );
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

async function createInitialCourse(
  application: INestApplication,
  instructor: AuthenticatedActor,
): Promise<InitialCourseResponse> {
  const response = await request(application.getHttpServer())
    .post('/api/v1/courses')
    .set('Origin', ORIGIN)
    .set('Cookie', instructor.cookie)
    .set('X-CSRF-Token', instructor.csrfToken)
    .send({
      title: 'Moderation draft',
      description: null,
      price: { amount: 0, currency: 'USD' },
      lessons: [{ title: 'First lesson', order: 0, contentProvenanceId: null }],
    })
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

async function createPublishedInitial(
  application: INestApplication,
  instructor: AuthenticatedActor,
  moderator: AuthenticatedActor,
): Promise<InitialCourseResponse> {
  const draft = await createInitialCourse(application, instructor);
  await submit(application, instructor, draft).expect(200);
  await review(application, moderator, draft, { decision: 'ACCEPT' }).expect(200);
  await request(application.getHttpServer())
    .post(
      `/api/v1/moderation/courses/${draft.courseId}/revisions/${draft.currentInitialCandidateId}/publish`,
    )
    .set('Origin', ORIGIN)
    .set('Cookie', moderator.cookie)
    .set('X-CSRF-Token', moderator.csrfToken)
    .send({ expectedCourseVersion: draft.courseVersion })
    .expect(200);
  return draft;
}

async function createPublishedInitialWithTwoLessons(
  application: INestApplication,
  instructor: AuthenticatedActor,
  moderator: AuthenticatedActor,
): Promise<InitialCourseResponse> {
  const response = await request(application.getHttpServer())
    .post('/api/v1/courses')
    .set('Origin', ORIGIN)
    .set('Cookie', instructor.cookie)
    .set('X-CSRF-Token', instructor.csrfToken)
    .send({
      title: 'Two-lesson visibility snapshot',
      description: null,
      price: { amount: 0, currency: 'USD' },
      lessons: [
        { title: 'First lesson', order: 0, contentProvenanceId: null },
        { title: 'Second lesson', order: 1, contentProvenanceId: null },
      ],
    })
    .expect(201);
  const data = response.body?.data;
  if (
    typeof data?.courseId !== 'string' ||
    typeof data?.courseVersion !== 'number' ||
    typeof data?.currentInitialCandidateId !== 'string'
  ) {
    throw new Error('Expected initial Catalog response identifiers.');
  }
  const draft: InitialCourseResponse = data;
  await submit(application, instructor, draft).expect(200);
  await review(application, moderator, draft, { decision: 'ACCEPT' }).expect(200);
  await request(application.getHttpServer())
    .post(
      `/api/v1/moderation/courses/${draft.courseId}/revisions/${draft.currentInitialCandidateId}/publish`,
    )
    .set('Origin', ORIGIN)
    .set('Cookie', moderator.cookie)
    .set('X-CSRF-Token', moderator.csrfToken)
    .send({ expectedCourseVersion: draft.courseVersion })
    .expect(200);
  return draft;
}

async function persistUnconfirmedPublication(
  draft: InitialCourseResponse,
  moderatorId: string,
): Promise<void> {
  await activeObserver.transaction(async (manager) => {
    await manager.query(
      `UPDATE "${activePlan.schemaName}".catalog_courses
       SET current_published_revision_id = $2, current_initial_candidate_id = NULL,
           course_version = $3 WHERE id = $1`,
      [draft.courseId, draft.currentInitialCandidateId, draft.courseVersion + 1],
    );
    await manager.query(
      `INSERT INTO "${activePlan.schemaName}".catalog_course_publication_history
       (course_id, published_revision_id, previous_published_revision_id, published_by_id, course_version)
       VALUES ($1, $2, NULL, $3, $4)`,
      [draft.courseId, draft.currentInitialCandidateId, moderatorId, draft.courseVersion + 1],
    );
  });
}

function moderateVisibility(
  application: INestApplication,
  moderator: AuthenticatedActor,
  courseId: string,
  input: PublicVisibilityRequest,
): Test {
  return request(application.getHttpServer())
    .post(`/api/v1/moderation/courses/${courseId}/public-visibility`)
    .set('Origin', ORIGIN)
    .set('Cookie', moderator.cookie)
    .set('X-CSRF-Token', moderator.csrfToken)
    .send(input);
}

async function readCurrentPublishedStableLessonId(courseId: string): Promise<string> {
  const stableLessonIds = await readCurrentPublishedStableLessonIds(courseId);
  const stableLessonId = stableLessonIds[0];
  if (stableLessonId === undefined) throw new Error('Expected published stable lesson identifier.');
  return stableLessonId;
}

async function readCurrentPublishedStableLessonIds(courseId: string): Promise<readonly string[]> {
  const rows = await activeObserver.query(
    `SELECT lesson.stable_lesson_id
     FROM "${activePlan.schemaName}".catalog_course_revision_lessons AS lesson
     INNER JOIN "${activePlan.schemaName}".catalog_courses AS course
       ON course.current_published_revision_id = lesson.course_revision_id
     WHERE course.id = $1
     ORDER BY lesson.stable_lesson_id`,
    [courseId],
  );
  if (!rows.every(isPublishedStableLessonRow)) {
    throw new Error('Expected published stable lesson identifiers.');
  }
  return rows.map((row: PublishedStableLessonRow) => row.stable_lesson_id);
}

function isPublishedStableLessonRow(row: unknown): row is PublishedStableLessonRow {
  return (
    typeof row === 'object' &&
    row !== null &&
    'stable_lesson_id' in row &&
    typeof row.stable_lesson_id === 'string'
  );
}

async function expectCourseVersion(courseId: string, expectedCourseVersion: number): Promise<void> {
  const rows = await activeObserver.query(
    `SELECT course_version FROM "${activePlan.schemaName}".catalog_courses WHERE id = $1`,
    [courseId],
  );
  expect(rows).toEqual([{ course_version: expectedCourseVersion }]);
}

async function expectPublicVisibilityEventCount(courseId: string, count: number): Promise<void> {
  const rows = await activeObserver.query(
    `SELECT COUNT(*)::integer AS count
     FROM "${activePlan.schemaName}".catalog_course_public_visibility_events WHERE course_id = $1`,
    [courseId],
  );
  expect(rows).toEqual([{ count }]);
}

interface ExpectedPublicVisibilityState {
  readonly courseVersion: number;
  readonly listingState: PublicListingState;
  readonly listingReason: PublicListingReason;
  readonly restrictionScope: PublicRestrictionScope;
  readonly restrictionReason: PublicRestrictionReason;
  readonly sourceKind: 'INITIAL_MARKER' | 'MODERATION_EVENT';
}

async function expectPublicVisibilityState(
  courseId: string,
  expected: ExpectedPublicVisibilityState,
): Promise<void> {
  const rows = await activeObserver.query(
    `SELECT course_version, listing_state, listing_reason, restriction_scope, restriction_reason,
            source_kind, current_event_id, marker_history_id
     FROM "${activePlan.schemaName}".catalog_course_public_visibility_states WHERE course_id = $1`,
    [courseId],
  );
  expect(rows).toEqual([
    {
      course_version: expected.courseVersion,
      listing_state: expected.listingState,
      listing_reason: expected.listingReason,
      restriction_scope: expected.restrictionScope,
      restriction_reason: expected.restrictionReason,
      source_kind: expected.sourceKind,
      current_event_id: expected.sourceKind === 'MODERATION_EVENT' ? expect.any(String) : null,
      marker_history_id: expected.sourceKind === 'INITIAL_MARKER' ? expect.any(String) : null,
    },
  ]);
}

async function expectVisibilitySuccess(
  response: Response,
  courseId: string,
  courseVersion: number,
  listingState: PublicListingState,
  restrictionScope: PublicRestrictionScope,
  action: PublicVisibilityAction,
): Promise<void> {
  expect(response.body).toEqual({
    data: { courseId, courseVersion, listingState, restrictionScope, action },
  });
}

async function installVisibilityStateUpdateFailure(): Promise<() => Promise<void>> {
  const functionName = 'catalog_test_reject_visibility_state_update';
  const triggerName = 'trg_catalog_test_reject_visibility_state_update';
  await activeObserver.query(
    `CREATE FUNCTION "${activePlan.schemaName}".${functionName}()
     RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       RAISE EXCEPTION 'controlled visibility state update failure' USING ERRCODE = 'P0001';
     END $$`,
  );
  await activeObserver.query(
    `CREATE TRIGGER ${triggerName}
     BEFORE UPDATE ON "${activePlan.schemaName}".catalog_course_public_visibility_states
     FOR EACH ROW EXECUTE FUNCTION "${activePlan.schemaName}".${functionName}()`,
  );
  return async (): Promise<void> => {
    await activeObserver.query(
      `DROP TRIGGER IF EXISTS ${triggerName}
       ON "${activePlan.schemaName}".catalog_course_public_visibility_states`,
    );
    await activeObserver.query(
      `DROP FUNCTION IF EXISTS "${activePlan.schemaName}".${functionName}()`,
    );
  };
}

function submit(
  application: INestApplication,
  instructor: AuthenticatedActor,
  draft: InitialCourseResponse,
): Test {
  return request(application.getHttpServer())
    .post(`/api/v1/courses/${draft.courseId}/revisions/${draft.currentInitialCandidateId}/submit`)
    .set('Origin', ORIGIN)
    .set('Cookie', instructor.cookie)
    .set('X-CSRF-Token', instructor.csrfToken)
    .send({});
}

function review(
  application: INestApplication,
  moderator: AuthenticatedActor,
  draft: InitialCourseResponse,
  input: object,
): Test {
  return request(application.getHttpServer())
    .post(
      `/api/v1/moderation/courses/${draft.courseId}/revisions/${draft.currentInitialCandidateId}/review`,
    )
    .set('Origin', ORIGIN)
    .set('Cookie', moderator.cookie)
    .set('X-CSRF-Token', moderator.csrfToken)
    .send(input);
}

async function dispatchSubmit(
  application: INestApplication,
  instructor: AuthenticatedActor,
  draft: InitialCourseResponse,
): Promise<Response> {
  return submit(application, instructor, draft);
}

async function dispatchReplacement(
  application: INestApplication,
  instructor: AuthenticatedActor,
  draft: InitialCourseResponse,
): Promise<Response> {
  return request(application.getHttpServer())
    .post(
      `/api/v1/courses/${draft.courseId}/initial-candidates/${draft.currentInitialCandidateId}/replace`,
    )
    .set('Origin', ORIGIN)
    .set('Cookie', instructor.cookie)
    .set('X-CSRF-Token', instructor.csrfToken)
    .send({
      title: 'Contended replacement',
      description: null,
      price: { amount: 0, currency: 'USD' },
      lessons: [{ title: 'First lesson', order: 0, contentProvenanceId: null }],
    });
}

async function dispatchReview(
  application: INestApplication,
  moderator: AuthenticatedActor,
  draft: InitialCourseResponse,
  input: object,
): Promise<Response> {
  return review(application, moderator, draft, input);
}

async function expectRevisionLifecycle(revisionId: string, lifecycle: string): Promise<void> {
  const rows = await activeObserver.query(
    `SELECT lifecycle FROM "${activePlan.schemaName}".catalog_course_revisions WHERE id = $1`,
    [revisionId],
  );
  expect(rows).toEqual([{ lifecycle }]);
}

async function expectPublicationUntouched(draft: InitialCourseResponse): Promise<void> {
  const courses = await activeObserver.query(
    `SELECT current_initial_candidate_id, current_published_revision_id, course_version
     FROM "${activePlan.schemaName}".catalog_courses WHERE id = $1`,
    [draft.courseId],
  );
  expect(courses).toEqual([
    {
      current_initial_candidate_id: draft.currentInitialCandidateId,
      current_published_revision_id: null,
      course_version: draft.courseVersion,
    },
  ]);
}

async function lockCourse(runner: QueryRunner, courseId: string): Promise<void> {
  await runner.query(
    `SELECT id FROM "${activePlan.schemaName}".catalog_courses WHERE id = $1 FOR UPDATE`,
    [courseId],
  );
}

async function lockCapability(
  runner: QueryRunner,
  userId: string,
  capability: Capability,
): Promise<void> {
  await runner.query(
    `SELECT id FROM "${activePlan.schemaName}".identity_users WHERE id = $1 FOR UPDATE`,
    [userId],
  );
  await runner.query(
    `SELECT user_id FROM "${activePlan.schemaName}".identity_access_capabilities
     WHERE user_id = $1 AND capability = $2 FOR UPDATE`,
    [userId, capability],
  );
}

async function revokeCapability(
  runner: QueryRunner,
  userId: string,
  capability: Capability,
): Promise<void> {
  await runner.query(
    `UPDATE "${activePlan.schemaName}".identity_access_capabilities SET active = false
     WHERE user_id = $1 AND capability = $2`,
    [userId, capability],
  );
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
         SELECT 1 FROM unnest(pg_blocking_pids(pid)) AS blocking_pid WHERE blocking_pid = $1
       ) AS blocked_by_locker
       FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> $1`,
      [lockerBackendPid],
    );
    if (
      rows.length >= requiredWaiters &&
      rows.some((row: ObservedLockRow) => row.blocked_by_locker === true)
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

function readRecord(value: unknown, key: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Expected object at ${key}.`);
  }
  const result = (value as Record<string, unknown>)[key];
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    throw new Error(`Expected object value for ${key}.`);
  }
  return result as Record<string, unknown>;
}

function readRecordArray(
  value: Record<string, unknown>,
  key: string,
): readonly Record<string, unknown>[] {
  const result = value[key];
  if (!Array.isArray(result) || result.some((item) => typeof item !== 'object' || item === null)) {
    throw new Error(`Expected record array at ${key}.`);
  }
  return result as readonly Record<string, unknown>[];
}

function readStringArray(value: Record<string, unknown>, key: string): readonly string[] {
  const result = value[key];
  if (!Array.isArray(result) || !result.every((item) => typeof item === 'string')) {
    throw new Error(`Expected string array at ${key}.`);
  }
  return result;
}

function readRequestSchema(operation: Record<string, unknown>): Record<string, unknown> {
  const requestBody = readRecord(operation, 'requestBody');
  const content = readRecord(requestBody, 'content');
  return readRecord(readRecord(content, 'application/json'), 'schema');
}

function readResponseSchema(
  operation: Record<string, unknown>,
  status: string,
): Record<string, unknown> {
  const responses = readRecord(operation, 'responses');
  const response = readRecord(responses, status);
  const content = readRecord(response, 'content');
  return readRecord(readRecord(content, 'application/json'), 'schema');
}

function resolveRequestSchema(
  document: unknown,
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const ref = schema.$ref;
  if (ref === undefined) return schema;
  if (typeof ref !== 'string' || !ref.startsWith('#/components/schemas/')) {
    throw new Error('Expected an OpenAPI component schema reference.');
  }
  const schemaName = ref.slice('#/components/schemas/'.length);
  return readRecord(readRecord(readRecord(document, 'components'), 'schemas'), schemaName);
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
