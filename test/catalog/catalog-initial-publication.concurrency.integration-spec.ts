import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';

import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import request, { Response, Test } from 'supertest';
import { DataSource, QueryRunner } from 'typeorm';

import { AppModule } from '../../src/app.module';
import { AddCatalogInitialPublicListing1761091200000 } from '../../src/migrations/1761091200000-add-catalog-initial-public-listing';
import { AddCatalogPublicVisibility1761177600000 } from '../../src/migrations/1761177600000-add-catalog-public-visibility';
import { AddCatalogLaterRevisionPublicationHistory1761264000000 } from '../../src/migrations/1761264000000-add-catalog-later-revision-publication-history';
import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import { TypeOrmCatalogCommerceSnapshotFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-commerce-snapshot.factory';
import { configureApplication } from '../../src/main';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  IsolatedPostgresDatabaseOptions,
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

interface CatalogLockActivityRow {
  readonly blocking_pids?: unknown;
  readonly pid?: unknown;
  readonly query?: unknown;
  readonly wait_event_type?: unknown;
}

interface ObservedLockRow {
  readonly blocked_by_locker?: unknown;
}

type Capability = 'content_moderator' | 'instructor';

let activeObserver: DataSource;
let activePlan: IsolatedPostgresPlan;

describe('Catalog initial publication concurrency', () => {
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
    app = await createCatalogApplication();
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

  it('C5 publishes an accepted current initial revision atomically while keeping it ACCEPTED', async () => {
    const moderator = await createModerator(app, observer, plan);
    const draft = await createAcceptedInitial(app, moderator);

    const response = await publish(app, moderator, draft, draft.courseVersion).expect(200);

    expect(response.body.data).toEqual(
      expect.objectContaining({
        courseId: draft.courseId,
        publishedRevisionId: draft.currentInitialCandidateId,
        courseVersion: draft.courseVersion + 1,
        publishedAt: expect.any(String),
      }),
    );
    await expectPublishedState(draft, moderator.userId);
    await expectInitialPublicListing(draft);
  });

  it('C5 permits the owner after a lawful instructor-to-moderator role transition and another moderator review', async () => {
    const owner = await createInstructor(app, observer, plan);
    const reviewer = await createModerator(app, observer, plan);
    const draft = await createInitialCourse(app, owner);

    await submit(app, owner, draft).expect(200);
    await review(app, reviewer, draft, { decision: 'ACCEPT' }).expect(200);
    await expectReviewedRevision(draft.currentInitialCandidateId, reviewer.userId);
    await observer.query(
      `UPDATE "${plan.schemaName}".identity_access_capabilities SET active = false
       WHERE user_id = $1 AND capability = 'instructor'`,
      [owner.userId],
    );
    await grantCapability(observer, plan, owner.userId, 'content_moderator');
    const publisher = { ...owner, csrfToken: await activeCsrf(app, owner.cookie) };

    const response = await publish(app, publisher, draft, draft.courseVersion).expect(200);

    expect(response.body.data).toEqual(
      expect.objectContaining({
        courseId: draft.courseId,
        publishedRevisionId: draft.currentInitialCandidateId,
        courseVersion: draft.courseVersion + 1,
      }),
    );
    await expectPublishedState(draft, owner.userId);
  });

  it('C5 rejects a stale expected course version without changing pointer, lifecycle, or history', async () => {
    const moderator = await createModerator(app, observer, plan);
    const draft = await createAcceptedInitial(app, moderator);

    const response = await publish(app, moderator, draft, draft.courseVersion + 1).expect(409);

    expect(response.body.code).toBe('STALE_COURSE_VERSION');
    await expectUnpublishedAcceptedState(draft);
  });

  it('rejects an initial public listing that binds a course to another course history', async () => {
    const moderator = await createModerator(app, observer, plan);
    const target = await createAcceptedInitial(app, moderator);
    const source = await createAcceptedInitial(app, moderator);
    await publish(app, moderator, source, source.courseVersion).expect(200);

    const foreignHistoryId = await readPublicationHistoryId(source);
    await expect(
      observer.query(
        `INSERT INTO "${plan.schemaName}".catalog_course_public_listings (course_id, publication_history_id)
         VALUES ($1, $2)`,
        [target.courseId, foreignHistoryId],
      ),
    ).rejects.toMatchObject({ code: '23503' });

    await expectInitialPublicListing(source);
    await expectNoInitialPublicListing(target.courseId);
  });

  it('rolls back first publication when the initial listing write fails', async () => {
    const moderator = await createModerator(app, observer, plan);
    const draft = await createAcceptedInitial(app, moderator);
    const removeFault = await installInitialPublicListingFailure();

    try {
      const response = await publish(app, moderator, draft, draft.courseVersion);

      expect(response.status).toBe(500);
      await expectUnpublishedAcceptedState(draft);
    } finally {
      await removeFault();
    }
  });

  it('rolls back first publication when initial marker visibility-state insertion fails', async () => {
    const moderator = await createModerator(app, observer, plan);
    const draft = await createAcceptedInitial(app, moderator);
    const removeFault = await installInitialVisibilityStateFailure();

    try {
      await publish(app, moderator, draft, draft.courseVersion).expect(500);
      await expectUnpublishedAcceptedState(draft);
      const states = await observer.query(
        `SELECT COUNT(*)::integer AS count
         FROM "${plan.schemaName}".catalog_course_public_visibility_states WHERE course_id = $1`,
        [draft.courseId],
      );
      expect(states).toEqual([{ count: 0 }]);
      const events = await observer.query(
        `SELECT COUNT(*)::integer AS count
         FROM "${plan.schemaName}".catalog_course_public_visibility_events WHERE course_id = $1`,
        [draft.courseId],
      );
      expect(events).toEqual([{ count: 0 }]);
    } finally {
      await removeFault();
    }
  });

  it('does not backfill an initial public listing for a publication created before the migration', async () => {
    const legacyPlan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(randomBytes(32).toString('hex'), await loopbackPort()),
    );
    const legacyRun = await startIsolatedPostgres(legacyPlan);
    const originalObserver = activeObserver;
    const originalPlan = activePlan;
    let legacyApplication: INestApplication | undefined;
    let legacyObserver: DataSource | undefined;
    let verification: DataSource | undefined;

    try {
      await legacyRun.migrate({ createDataSource: createPreInitialListingDataSource });
      applyEnvironment(legacyPlan);
      legacyObserver = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(legacyPlan));
      await legacyObserver.initialize();
      activeObserver = legacyObserver;
      activePlan = legacyPlan;
      legacyApplication = await createCatalogApplication();
      const moderator = await createModerator(legacyApplication, legacyObserver, legacyPlan);
      const draft = await seedPreLaterAcceptedInitial(legacyObserver, legacyPlan, moderator.userId);
      await persistPreInitialListingPublication(legacyObserver, draft, moderator.userId);
      await legacyApplication.close();
      legacyApplication = undefined;
      await legacyObserver.destroy();
      legacyObserver = undefined;

      await legacyRun.migrate({ createDataSource: createIdentityDataSource });
      verification = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(legacyPlan));
      await verification.initialize();
      const history = await verification.query(
        `SELECT published_revision_id, published_by_id, course_version
         FROM "${legacyPlan.schemaName}".catalog_course_publication_history WHERE course_id = $1`,
        [draft.courseId],
      );
      expect(history).toEqual([
        {
          published_revision_id: draft.currentInitialCandidateId,
          published_by_id: moderator.userId,
          course_version: draft.courseVersion + 1,
        },
      ]);
      const listings = await verification.query(
        `SELECT COUNT(*)::integer AS count
         FROM "${legacyPlan.schemaName}".catalog_course_public_listings WHERE course_id = $1`,
        [draft.courseId],
      );
      expect(listings).toEqual([{ count: 0 }]);
      await expectLegacyCommerceDenial(
        verification,
        legacyPlan.schemaName,
        draft.courseId,
        draft.currentInitialCandidateId,
      );
    } finally {
      activeObserver = originalObserver;
      activePlan = originalPlan;
      applyEnvironment(originalPlan);
      const results = await Promise.allSettled([
        legacyApplication?.close() ?? Promise.resolve(),
        legacyObserver?.isInitialized ? legacyObserver.destroy() : Promise.resolve(),
        verification?.isInitialized ? verification.destroy() : Promise.resolve(),
        legacyRun.cleanup(),
      ]);
      const failed = results.find((result) => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    }
  });

  it('seeds marker-proven visibility state while leaving pre-marker publications unconfirmed', async () => {
    const legacyPlan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(randomBytes(32).toString('hex'), await loopbackPort()),
    );
    const legacyRun = await startIsolatedPostgres(legacyPlan);
    const originalObserver = activeObserver;
    const originalPlan = activePlan;
    let legacyApplication: INestApplication | undefined;
    let legacyObserver: DataSource | undefined;
    let verification: DataSource | undefined;

    try {
      await legacyRun.migrate({ createDataSource: createPrePublicVisibilityDataSource });
      applyEnvironment(legacyPlan);
      legacyObserver = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(legacyPlan));
      await legacyObserver.initialize();
      activeObserver = legacyObserver;
      activePlan = legacyPlan;
      legacyApplication = await createCatalogApplication();
      const moderator = await createModerator(legacyApplication, legacyObserver, legacyPlan);
      const markerProven = await seedPreLaterAcceptedInitial(
        legacyObserver,
        legacyPlan,
        moderator.userId,
      );
      const preMarker = await seedPreLaterAcceptedInitial(
        legacyObserver,
        legacyPlan,
        moderator.userId,
      );
      await persistPrePublicVisibilityPublication(
        legacyObserver,
        markerProven,
        moderator.userId,
        true,
      );
      await persistPrePublicVisibilityPublication(
        legacyObserver,
        preMarker,
        moderator.userId,
        false,
      );
      await legacyApplication.close();
      legacyApplication = undefined;
      await legacyObserver.destroy();
      legacyObserver = undefined;

      await legacyRun.migrate({ createDataSource: createIdentityDataSource });
      verification = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(legacyPlan));
      await verification.initialize();
      const states = await verification.query(
        `SELECT course_id, listing_state, listing_reason, restriction_scope, restriction_reason,
                source_kind, current_event_id, marker_history_id
         FROM "${legacyPlan.schemaName}".catalog_course_public_visibility_states
         ORDER BY course_id`,
      );
      expect(states).toEqual([
        {
          course_id: markerProven.courseId,
          listing_state: 'LISTED',
          listing_reason: 'NONE',
          restriction_scope: 'NONE',
          restriction_reason: 'NONE',
          source_kind: 'INITIAL_MARKER',
          current_event_id: null,
          marker_history_id: expect.any(String),
        },
      ]);
    } finally {
      activeObserver = originalObserver;
      activePlan = originalPlan;
      applyEnvironment(originalPlan);
      const results = await Promise.allSettled([
        legacyApplication?.close() ?? Promise.resolve(),
        legacyObserver?.isInitialized ? legacyObserver.destroy() : Promise.resolve(),
        verification?.isInitialized ? verification.destroy() : Promise.resolve(),
        legacyRun.cleanup(),
      ]);
      const failed = results.find((result) => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    }
  });

  it('registers the later-revision migration immediately after the P4 visibility migration', () => {
    const source = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    expect(source.options.migrations).toEqual(
      expect.arrayContaining([
        AddCatalogPublicVisibility1761177600000,
        AddCatalogLaterRevisionPublicationHistory1761264000000,
      ]),
    );
    const migrations = source.options.migrations;
    if (!Array.isArray(migrations)) throw new Error('Expected ordered identity migrations.');
    expect(migrations.indexOf(AddCatalogLaterRevisionPublicationHistory1761264000000)).toBe(
      migrations.indexOf(AddCatalogPublicVisibility1761177600000) + 1,
    );
  });

  it('upgrades a populated legitimate P4 event without changing its preserved history and visibility rows', async () => {
    const legacyPlan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(randomBytes(32).toString('hex'), await loopbackPort()),
    );
    const legacyRun = await startIsolatedPostgres(legacyPlan);
    const originalObserver = activeObserver;
    const originalPlan = activePlan;
    let legacySource: DataSource | undefined;
    let verification: DataSource | undefined;
    let legacyApplication: INestApplication | undefined;
    try {
      await legacyRun.migrate({ createDataSource: createPreLaterRevisionDataSource });
      legacySource = createPreLaterRevisionDataSource(
        createIsolatedPostgresDatabaseOptions(legacyPlan),
      );
      await legacySource.initialize();
      const seeded = await seedPreLaterP4Visibility(legacySource, legacyPlan);
      await legacySource.destroy();
      legacySource = undefined;

      await legacyRun.migrate({ createDataSource: createIdentityDataSource });
      verification = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(legacyPlan));
      await verification.initialize();
      const preserved = await verification.query(
        `SELECT course.course_version, state.current_event_id, state.marker_history_id,
                state.listing_state, event.action, event.resulting_course_version,
                history.published_revision_id, history.course_version AS history_version
         FROM "${legacyPlan.schemaName}".catalog_courses course
         JOIN "${legacyPlan.schemaName}".catalog_course_public_visibility_states state
           ON state.course_id = course.id
         JOIN "${legacyPlan.schemaName}".catalog_course_public_visibility_events event
           ON event.id = state.current_event_id
         JOIN "${legacyPlan.schemaName}".catalog_course_public_listings listing
           ON listing.course_id = course.id
         JOIN "${legacyPlan.schemaName}".catalog_course_publication_history history
           ON history.id = listing.publication_history_id
         WHERE course.id = $1`,
        [seeded.courseId],
      );
      expect(preserved).toEqual([
        {
          course_version: 2,
          current_event_id: seeded.eventId,
          marker_history_id: null,
          listing_state: 'UNLISTED',
          action: 'UNLIST',
          resulting_course_version: 2,
          published_revision_id: seeded.revisionId,
          history_version: 1,
        },
      ]);

      applyEnvironment(legacyPlan);
      activeObserver = verification;
      activePlan = legacyPlan;
      legacyApplication = await createCatalogApplication();
      const owner = await createInstructor(legacyApplication, verification, legacyPlan);
      await verification.query(
        `UPDATE "${legacyPlan.schemaName}".catalog_courses SET owner_id = $2 WHERE id = $1`,
        [seeded.courseId, owner.userId],
      );
      await request(legacyApplication.getHttpServer())
        .get(`/api/v1/catalog/${seeded.courseId}`)
        .expect(404)
        .expect((response) => expect(response.body.code).toBe('catalog_not_public'));
      await request(legacyApplication.getHttpServer())
        .get(`/api/v1/courses/${seeded.courseId}`)
        .set('Cookie', owner.cookie)
        .expect(200)
        .expect((response) => expect(response.body.data.courseId).toBe(seeded.courseId));
    } finally {
      activeObserver = originalObserver;
      activePlan = originalPlan;
      applyEnvironment(originalPlan);
      const results = await Promise.allSettled([
        legacyApplication?.close() ?? Promise.resolve(),
        legacySource?.isInitialized ? legacySource.destroy() : Promise.resolve(),
        verification?.isInitialized ? verification.destroy() : Promise.resolve(),
        legacyRun.cleanup(),
      ]);
      const failed = results.find((result) => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    }
  });

  it('rejects duplicate historical publication selections before the later migration can partially apply', async () => {
    const legacyPlan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(randomBytes(32).toString('hex'), await loopbackPort()),
    );
    const legacyRun = await startIsolatedPostgres(legacyPlan);
    let legacySource: DataSource | undefined;
    try {
      await legacyRun.migrate({ createDataSource: createPreLaterRevisionDataSource });
      legacySource = createPreLaterRevisionDataSource(
        createIsolatedPostgresDatabaseOptions(legacyPlan),
      );
      await legacySource.initialize();
      await seedDuplicateHistoricalSelection(legacySource, legacyPlan);
      await legacySource.destroy();
      legacySource = undefined;

      await expect(
        legacyRun.migrate({ createDataSource: createIdentityDataSource }),
      ).rejects.toThrow('duplicate course-version selections');
      const verification = createPreLaterRevisionDataSource(
        createIsolatedPostgresDatabaseOptions(legacyPlan),
      );
      await verification.initialize();
      const rows = await verification.query(
        `SELECT count(*)::integer AS count
         FROM "${legacyPlan.schemaName}".catalog_course_publication_history`,
      );
      expect(rows).toEqual([{ count: 2 }]);
      await verification.destroy();
    } finally {
      if (legacySource?.isInitialized) await legacySource.destroy();
      await legacyRun.cleanup();
    }
  });

  it('C5 serializes two publication contenders behind an observed PostgreSQL Course lock', async () => {
    const firstModerator = await createModerator(app, observer, plan);
    const secondModerator = await createModerator(app, observer, plan);
    expect(firstModerator.userId).not.toBe(secondModerator.userId);
    const draft = await createAcceptedInitial(app, firstModerator);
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
        [draft.courseId],
      );
      first = dispatchPublish(app, firstModerator, draft, draft.courseVersion);
      await waitForObservedCourseLockWaiters(observer, lockerBackendPid, 1);
      second = dispatchPublish(secondApplication, secondModerator, draft, draft.courseVersion);
      await waitForObservedCourseLockWaiters(observer, lockerBackendPid, 2);
      await runner.commitTransaction();
      transactionClosed = true;

      const responses = await Promise.all([first, second]);
      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      expect(responses.find((response) => response.status === 409)?.body.code).toBe(
        'REVISION_NOT_CURRENT_ACCEPTED',
      );
      const winningModerator = responses[0]?.status === 200 ? firstModerator : secondModerator;
      await expectPublishedState(draft, winningModerator.userId);
      await expectInitialPublicListing(draft);
    } finally {
      if (!transactionClosed) await runner.rollbackTransaction();
      await runner.release();
      await locker.destroy();
      await Promise.allSettled([first, second].filter(isResponsePromise));
      await secondApplication.close();
    }
  });

  it('serializes distinct moderators behind the Course lock with one event and stale-version loser', async () => {
    const firstModerator = await createModerator(app, observer, plan);
    const secondModerator = await createModerator(app, observer, plan);
    expect(firstModerator.userId).not.toBe(secondModerator.userId);
    const draft = await createAcceptedInitial(app, firstModerator);
    await publish(app, firstModerator, draft, draft.courseVersion).expect(200);
    const expectedCourseVersion = draft.courseVersion + 1;
    let secondApplication: INestApplication | undefined;
    let locker: DataSource | undefined;
    let runner: QueryRunner | undefined;
    let transactionClosed = false;
    let first: Promise<Response> | undefined;
    let second: Promise<Response> | undefined;

    try {
      secondApplication = await createCatalogApplication();
      locker = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
      await locker.initialize();
      runner = locker.createQueryRunner();
      await runner.connect();
      await runner.startTransaction();
      const lockerBackendPid = await databaseBackendPid(runner);
      await runner.query(
        `SELECT id FROM "${plan.schemaName}".catalog_courses WHERE id = $1 FOR UPDATE`,
        [draft.courseId],
      );
      first = dispatchVisibility(app, firstModerator, draft.courseId, {
        action: 'UNLIST',
        expectedCourseVersion,
      });
      await waitForObservedCourseLockWaiters(observer, lockerBackendPid, 1);
      second = dispatchVisibility(secondApplication, secondModerator, draft.courseId, {
        action: 'UNLIST',
        expectedCourseVersion,
      });
      await waitForObservedCourseLockWaiters(observer, lockerBackendPid, 2);
      await runner.commitTransaction();
      transactionClosed = true;

      const responses = await Promise.all([first, second]);
      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      expect(responses.find((response) => response.status === 409)?.body.code).toBe(
        'STALE_COURSE_VERSION',
      );
      const durableState = await observer.query(
        `SELECT course.course_version, state.listing_state, state.restriction_scope,
                state.current_event_id, state.marker_history_id
         FROM "${plan.schemaName}".catalog_courses AS course
         INNER JOIN "${plan.schemaName}".catalog_course_public_visibility_states AS state
           ON state.course_id = course.id
         WHERE course.id = $1`,
        [draft.courseId],
      );
      expect(durableState).toEqual([
        {
          course_version: expectedCourseVersion + 1,
          listing_state: 'UNLISTED',
          restriction_scope: 'NONE',
          current_event_id: expect.any(String),
          marker_history_id: null,
        },
      ]);
      const eventCount = await observer.query(
        `SELECT COUNT(*)::integer AS count
         FROM "${plan.schemaName}".catalog_course_public_visibility_events WHERE course_id = $1`,
        [draft.courseId],
      );
      expect(eventCount).toEqual([{ count: 1 }]);
    } finally {
      if (runner?.isTransactionActive && !transactionClosed) await runner.rollbackTransaction();
      if (runner !== undefined && !runner.isReleased) await runner.release();
      if (locker?.isInitialized) await locker.destroy();
      await Promise.allSettled([first, second].filter(isResponsePromise));
      if (secondApplication !== undefined) await secondApplication.close();
    }
  });

  it('denies moderation after separate capability revocation while Course state remains unchanged', async () => {
    const moderator = await createModerator(app, observer, plan);
    const draft = await createAcceptedInitial(app, moderator);
    await publish(app, moderator, draft, draft.courseVersion).expect(200);
    const expectedCourseVersion = draft.courseVersion + 1;
    const locker = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await locker.initialize();
    const runner = locker.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    const lockerBackendPid = await databaseBackendPid(runner);
    let transactionClosed = false;
    let mutation: Promise<Response> | undefined;

    try {
      await lockCapability(runner, moderator.userId, 'content_moderator');
      mutation = dispatchVisibility(app, moderator, draft.courseId, {
        action: 'UNLIST',
        expectedCourseVersion,
      });
      await waitForObservedCatalogLocks(observer, lockerBackendPid, 1);
      await revokeCapability(runner, moderator.userId, 'content_moderator');
      await runner.commitTransaction();
      transactionClosed = true;

      const response = await mutation;
      expect(response.status).toBe(403);
      expect(response.body.code).toBe('catalog_moderator_required');
      const durableState = await observer.query(
        `SELECT course.course_version, state.listing_state, state.restriction_scope,
                state.current_event_id, state.marker_history_id
         FROM "${plan.schemaName}".catalog_courses AS course
         INNER JOIN "${plan.schemaName}".catalog_course_public_visibility_states AS state
           ON state.course_id = course.id
         WHERE course.id = $1`,
        [draft.courseId],
      );
      expect(durableState).toEqual([
        {
          course_version: expectedCourseVersion,
          listing_state: 'LISTED',
          restriction_scope: 'NONE',
          current_event_id: null,
          marker_history_id: expect.any(String),
        },
      ]);
      const eventCount = await observer.query(
        `SELECT COUNT(*)::integer AS count
         FROM "${plan.schemaName}".catalog_course_public_visibility_events WHERE course_id = $1`,
        [draft.courseId],
      );
      expect(eventCount).toEqual([{ count: 0 }]);
    } finally {
      if (!transactionClosed) await runner.rollbackTransaction();
      await runner.release();
      await locker.destroy();
      await Promise.allSettled([mutation].filter(isResponsePromise));
    }
  });

  it('C4 serializes two review contenders behind an observed PostgreSQL Course lock', async () => {
    const owner = await createInstructor(app, observer, plan);
    const firstModerator = await createModerator(app, observer, plan);
    const secondModerator = await createModerator(app, observer, plan);
    expect(firstModerator.userId).not.toBe(secondModerator.userId);
    const draft = await createInitialCourse(app, owner);
    await submit(app, owner, draft).expect(200);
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
        [draft.courseId],
      );
      first = dispatchReview(app, firstModerator, draft, { decision: 'ACCEPT' });
      await waitForObservedCourseLockWaiters(observer, lockerBackendPid, 1);
      second = dispatchReview(secondApplication, secondModerator, draft, { decision: 'ACCEPT' });
      await waitForObservedCourseLockWaiters(observer, lockerBackendPid, 2);
      await runner.commitTransaction();
      transactionClosed = true;

      const responses = await Promise.all([first, second]);
      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      const winningModerator = responses[0]?.status === 200 ? firstModerator : secondModerator;
      await expectReviewedRevision(draft.currentInitialCandidateId, winningModerator.userId);
      await expectUnpublishedAcceptedState(draft);
    } finally {
      if (!transactionClosed) await runner.rollbackTransaction();
      await runner.release();
      await locker.destroy();
      await Promise.allSettled([first, second].filter(isResponsePromise));
      await secondApplication.close();
    }
  });

  it('C5 denies publication after content_moderator revocation behind an observed real lock wait', async () => {
    const moderator = await createModerator(app, observer, plan);
    const draft = await createAcceptedInitial(app, moderator);
    const locker = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await locker.initialize();
    const runner = locker.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    const lockerBackendPid = await databaseBackendPid(runner);
    let transactionClosed = false;
    let published: Promise<Response> | undefined;

    try {
      await lockCapability(runner, moderator.userId, 'content_moderator');
      published = dispatchPublish(app, moderator, draft, draft.courseVersion);
      await waitForObservedCatalogLocks(observer, lockerBackendPid, 1);
      await revokeCapability(runner, moderator.userId, 'content_moderator');
      await runner.commitTransaction();
      transactionClosed = true;

      expect((await published).status).toBe(403);
      await expectUnpublishedAcceptedState(draft);
    } finally {
      if (!transactionClosed) await runner.rollbackTransaction();
      await runner.release();
      await locker.destroy();
      await Promise.allSettled([published].filter(isResponsePromise));
    }
  });
});

async function createCatalogApplication(): Promise<INestApplication> {
  const application = await NestFactory.create(AppModule, { abortOnError: false, logger: false });
  configureApplication(application);
  await application.init();
  return application;
}

async function expectLegacyCommerceDenial(
  source: DataSource,
  schemaName: string,
  courseId: string,
  revisionId: string,
): Promise<void> {
  const runner = source.createQueryRunner();
  await runner.connect();
  await runner.startTransaction();
  try {
    const history = await runner.query(
      `SELECT id, published_by_id FROM "${schemaName}".catalog_course_publication_history
       WHERE course_id = $1`,
      [courseId],
    );
    const historyId = history[0]?.id;
    const actorId = history[0]?.published_by_id;
    if (typeof historyId !== 'string' || typeof actorId !== 'string')
      throw new Error('Expected legacy publication identifiers.');
    const snapshots = TypeOrmCatalogCommerceSnapshotFactory.withManager(runner.manager).snapshots;
    const input = { actorId, courseIds: [courseId] };
    await expect(snapshots.lockPurchasableSnapshots(input)).resolves.toEqual({
      kind: 'FAILURE',
      reason: 'COURSE_NOT_PURCHASABLE',
      courseId,
    });
    await expect(
      runner.query(
        `SELECT current_published_revision_id AS revision_id
           FROM "${schemaName}".catalog_courses WHERE id = $1`,
        [courseId],
      ),
    ).resolves.toEqual([{ revision_id: revisionId }]);
    await runner.query('SAVEPOINT marker_only');
    await runner.query(
      `INSERT INTO "${schemaName}".catalog_course_public_listings
       (course_id, publication_history_id) VALUES ($1, $2)`,
      [courseId, historyId],
    );
    await expect(snapshots.lockPurchasableSnapshots(input)).resolves.toEqual({
      kind: 'FAILURE',
      reason: 'CATALOG_SNAPSHOT_CORRUPT',
      courseId,
    });
    await runner.query('ROLLBACK TO SAVEPOINT marker_only');

    await runner.query('SAVEPOINT orphan_event');
    await insertOrphanVisibilityEvent(runner, schemaName, courseId, actorId);
    await expect(snapshots.lockPurchasableSnapshots(input)).resolves.toEqual({
      kind: 'FAILURE',
      reason: 'CATALOG_SNAPSHOT_CORRUPT',
      courseId,
    });
    await runner.query('ROLLBACK TO SAVEPOINT orphan_event');

    await runner.query('SAVEPOINT later_publication');
    const laterRevisionId = await insertLaterPublicationWithoutVisibilityState(
      runner,
      schemaName,
      courseId,
      revisionId,
      actorId,
    );
    await expect(snapshots.lockPurchasableSnapshots(input)).resolves.toEqual({
      kind: 'FAILURE',
      reason: 'CATALOG_SNAPSHOT_CORRUPT',
      courseId,
    });
    await insertTrustedInitialMarkerState(runner, schemaName, courseId, historyId);
    await expect(snapshots.lockPurchasableSnapshots(input)).resolves.toEqual({
      kind: 'SUCCESS',
      snapshots: [
        {
          courseId,
          courseRevisionId: laterRevisionId,
          priceMinorUnits: 9,
          currencyCode: 'USD',
        },
      ],
    });
    await runner.query('ROLLBACK TO SAVEPOINT later_publication');

    await insertModeratedStateWithoutPublicListing(runner, schemaName, courseId, actorId);
    await expect(snapshots.lockPurchasableSnapshots(input)).resolves.toEqual({
      kind: 'FAILURE',
      reason: 'CATALOG_SNAPSHOT_CORRUPT',
      courseId,
    });
    await insertInitialPublicListing(runner, schemaName, courseId, historyId);
    await expect(snapshots.lockPurchasableSnapshots(input)).resolves.toEqual({
      kind: 'SUCCESS',
      snapshots: [
        {
          courseId,
          courseRevisionId: revisionId,
          priceMinorUnits: 0,
          currencyCode: 'USD',
        },
      ],
    });
  } finally {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    await runner.release();
  }
}

async function insertOrphanVisibilityEvent(
  runner: QueryRunner,
  schemaName: string,
  courseId: string,
  actorId: string,
): Promise<void> {
  await runner.query(
    `UPDATE "${schemaName}".catalog_courses SET course_version = 2 WHERE id = $1`,
    [courseId],
  );
  await runner.query(
    `INSERT INTO "${schemaName}".catalog_course_public_visibility_events
       (course_id, actor_id, action, before_listing_state, before_listing_reason,
        before_restriction_scope, before_restriction_reason, after_listing_state,
        after_listing_reason, after_restriction_scope, after_restriction_reason,
        expected_course_version, resulting_course_version, affected_lesson_count)
     VALUES ($1, $2, 'UNLIST', 'LISTED', 'NONE', 'NONE', 'NONE', 'UNLISTED',
             'OUTDATED', 'NONE', 'NONE', 1, 2, 0)`,
    [courseId, actorId],
  );
}

async function insertLaterPublicationWithoutVisibilityState(
  runner: QueryRunner,
  schemaName: string,
  courseId: string,
  previousRevisionId: string,
  actorId: string,
): Promise<string> {
  const laterRevisionId = randomUUID();
  await runner.query(
    `INSERT INTO "${schemaName}".catalog_course_revisions
       (id, course_id, revision_number, initial_generation, kind, source_revision_id,
        base_course_version, minor_lineage_root_revision_id, lifecycle, title, description,
        price_amount, price_currency)
     VALUES ($1, $2, 2, NULL, 'MINOR', $3, 1, $3, 'ACCEPTED',
             'Historical later publication', NULL, 9, 'USD')`,
    [laterRevisionId, courseId, previousRevisionId],
  );
  await runner.query(
    `UPDATE "${schemaName}".catalog_courses
       SET current_published_revision_id = $2, course_version = 2 WHERE id = $1`,
    [courseId, laterRevisionId],
  );
  await runner.query(
    `INSERT INTO "${schemaName}".catalog_course_publication_history
       (course_id, published_revision_id, previous_published_revision_id, published_by_id,
        course_version, transition_kind)
     VALUES ($1, $2, $3, $4, 2, 'LATER_PUBLICATION')`,
    [courseId, laterRevisionId, previousRevisionId, actorId],
  );
  return laterRevisionId;
}

async function insertTrustedInitialMarkerState(
  runner: QueryRunner,
  schemaName: string,
  courseId: string,
  historyId: string,
): Promise<void> {
  await runner.query(
    `INSERT INTO "${schemaName}".catalog_course_public_listings
       (course_id, publication_history_id) VALUES ($1, $2)`,
    [courseId, historyId],
  );
  await runner.query(
    `INSERT INTO "${schemaName}".catalog_course_public_visibility_states
       (course_id, listing_state, listing_reason, restriction_scope, restriction_reason,
        course_version, marker_history_id, source_kind)
     VALUES ($1, 'LISTED', 'NONE', 'NONE', 'NONE', 2, $2, 'INITIAL_MARKER')`,
    [courseId, historyId],
  );
}

async function insertModeratedStateWithoutPublicListing(
  runner: QueryRunner,
  schemaName: string,
  courseId: string,
  actorId: string,
): Promise<void> {
  await runner.query(
    `UPDATE "${schemaName}".catalog_courses SET course_version = 2 WHERE id = $1`,
    [courseId],
  );
  const events = await runner.query(
    `INSERT INTO "${schemaName}".catalog_course_public_visibility_events
       (course_id, actor_id, action, before_listing_state, before_listing_reason,
        before_restriction_scope, before_restriction_reason, after_listing_state,
        after_listing_reason, after_restriction_scope, after_restriction_reason,
        expected_course_version, resulting_course_version, affected_lesson_count)
     VALUES ($1, $2, 'RELIST', 'UNLISTED', 'OUTDATED', 'NONE', 'NONE', 'LISTED',
             'NONE', 'NONE', 'NONE', 1, 2, 0)
     RETURNING id`,
    [courseId, actorId],
  );
  const eventId = events[0]?.id;
  if (typeof eventId !== 'string') throw new Error('Expected visibility event identifier.');
  await runner.query(
    `INSERT INTO "${schemaName}".catalog_course_public_visibility_states
       (course_id, listing_state, listing_reason, restriction_scope, restriction_reason,
        course_version, current_event_id, source_kind)
     VALUES ($1, 'LISTED', 'NONE', 'NONE', 'NONE', 2, $2, 'MODERATION_EVENT')`,
    [courseId, eventId],
  );
}

async function insertInitialPublicListing(
  runner: QueryRunner,
  schemaName: string,
  courseId: string,
  historyId: string,
): Promise<void> {
  await runner.query(
    `INSERT INTO "${schemaName}".catalog_course_public_listings
       (course_id, publication_history_id) VALUES ($1, $2)`,
    [courseId, historyId],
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
  const rows = await source.query(
    `SELECT id FROM "${currentPlan.schemaName}".identity_users WHERE normalized_email = $1`,
    [email],
  );
  const userId = rows[0]?.id;
  if (typeof userId !== 'string') throw new Error('Expected registered catalog user.');
  return { cookie, csrfToken: await activeCsrf(application, cookie), userId };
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
      title: 'Publication draft',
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

async function createAcceptedInitial(
  application: INestApplication,
  moderator: AuthenticatedActor,
): Promise<InitialCourseResponse> {
  const instructor = await createInstructor(application, activeObserver, activePlan);
  const draft = await createInitialCourse(application, instructor);
  await submit(application, instructor, draft).expect(200);
  await review(application, moderator, draft, { decision: 'ACCEPT' }).expect(200);
  return draft;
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

function publish(
  application: INestApplication,
  moderator: AuthenticatedActor,
  draft: InitialCourseResponse,
  expectedCourseVersion: number,
): Test {
  return request(application.getHttpServer())
    .post(
      `/api/v1/moderation/courses/${draft.courseId}/revisions/${draft.currentInitialCandidateId}/publish`,
    )
    .set('Origin', ORIGIN)
    .set('Cookie', moderator.cookie)
    .set('X-CSRF-Token', moderator.csrfToken)
    .send({ expectedCourseVersion });
}

async function dispatchPublish(
  application: INestApplication,
  moderator: AuthenticatedActor,
  draft: InitialCourseResponse,
  expectedCourseVersion: number,
): Promise<Response> {
  return publish(application, moderator, draft, expectedCourseVersion);
}

async function dispatchVisibility(
  application: INestApplication,
  moderator: AuthenticatedActor,
  courseId: string,
  input: object,
): Promise<Response> {
  return request(application.getHttpServer())
    .post(`/api/v1/moderation/courses/${courseId}/public-visibility`)
    .set('Origin', ORIGIN)
    .set('Cookie', moderator.cookie)
    .set('X-CSRF-Token', moderator.csrfToken)
    .send(input);
}

async function dispatchReview(
  application: INestApplication,
  moderator: AuthenticatedActor,
  draft: InitialCourseResponse,
  input: object,
): Promise<Response> {
  return review(application, moderator, draft, input);
}

async function expectPublishedState(
  draft: InitialCourseResponse,
  moderatorId: string,
): Promise<void> {
  const course = await activeObserver.query(
    `SELECT current_initial_candidate_id, current_published_revision_id, course_version
     FROM "${activePlan.schemaName}".catalog_courses WHERE id = $1`,
    [draft.courseId],
  );
  expect(course).toEqual([
    {
      current_initial_candidate_id: null,
      current_published_revision_id: draft.currentInitialCandidateId,
      course_version: draft.courseVersion + 1,
    },
  ]);
  await expectRevisionLifecycle(draft.currentInitialCandidateId, 'ACCEPTED');
  const history = await activeObserver.query(
    `SELECT course_id, published_revision_id, previous_published_revision_id, published_by_id, course_version
     FROM "${activePlan.schemaName}".catalog_course_publication_history WHERE course_id = $1`,
    [draft.courseId],
  );
  expect(history).toEqual([
    {
      course_id: draft.courseId,
      published_revision_id: draft.currentInitialCandidateId,
      previous_published_revision_id: null,
      published_by_id: moderatorId,
      course_version: draft.courseVersion + 1,
    },
  ]);
}

async function expectUnpublishedAcceptedState(draft: InitialCourseResponse): Promise<void> {
  const course = await activeObserver.query(
    `SELECT current_initial_candidate_id, current_published_revision_id, course_version
     FROM "${activePlan.schemaName}".catalog_courses WHERE id = $1`,
    [draft.courseId],
  );
  expect(course).toEqual([
    {
      current_initial_candidate_id: draft.currentInitialCandidateId,
      current_published_revision_id: null,
      course_version: draft.courseVersion,
    },
  ]);
  await expectRevisionLifecycle(draft.currentInitialCandidateId, 'ACCEPTED');
  const history = await activeObserver.query(
    `SELECT COUNT(*)::integer AS count FROM "${activePlan.schemaName}".catalog_course_publication_history WHERE course_id = $1`,
    [draft.courseId],
  );
  expect(history).toEqual([{ count: 0 }]);
  await expectNoInitialPublicListing(draft.courseId);
}

async function expectInitialPublicListing(draft: InitialCourseResponse): Promise<void> {
  const historyId = await readPublicationHistoryId(draft);
  const listings = await activeObserver.query(
    `SELECT course_id, publication_history_id
     FROM "${activePlan.schemaName}".catalog_course_public_listings WHERE course_id = $1`,
    [draft.courseId],
  );
  expect(listings).toEqual([{ course_id: draft.courseId, publication_history_id: historyId }]);
}

async function expectNoInitialPublicListing(courseId: string): Promise<void> {
  const listings = await activeObserver.query(
    `SELECT COUNT(*)::integer AS count
     FROM "${activePlan.schemaName}".catalog_course_public_listings WHERE course_id = $1`,
    [courseId],
  );
  expect(listings).toEqual([{ count: 0 }]);
}

async function readPublicationHistoryId(draft: InitialCourseResponse): Promise<string> {
  const history = await activeObserver.query(
    `SELECT id FROM "${activePlan.schemaName}".catalog_course_publication_history WHERE course_id = $1`,
    [draft.courseId],
  );
  if (history.length !== 1)
    throw new Error('Expected exactly one initial publication history row.');
  const historyId = history[0]?.id;
  if (typeof historyId !== 'string')
    throw new Error('Expected initial publication history identifier.');
  return historyId;
}

async function installInitialPublicListingFailure(): Promise<() => Promise<void>> {
  const functionName = 'catalog_test_reject_initial_public_listing';
  const triggerName = 'trg_catalog_test_reject_initial_public_listing';
  await activeObserver.query(
    `CREATE FUNCTION "${activePlan.schemaName}".${functionName}()
     RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       RAISE EXCEPTION 'controlled initial public listing failure' USING ERRCODE = 'P0001';
     END $$`,
  );
  await activeObserver.query(
    `CREATE TRIGGER ${triggerName}
     BEFORE INSERT ON "${activePlan.schemaName}".catalog_course_public_listings
     FOR EACH ROW EXECUTE FUNCTION "${activePlan.schemaName}".${functionName}()`,
  );
  return async (): Promise<void> => {
    await activeObserver.query(
      `DROP TRIGGER IF EXISTS ${triggerName} ON "${activePlan.schemaName}".catalog_course_public_listings`,
    );
    await activeObserver.query(
      `DROP FUNCTION IF EXISTS "${activePlan.schemaName}".${functionName}()`,
    );
  };
}

async function installInitialVisibilityStateFailure(): Promise<() => Promise<void>> {
  const functionName = 'catalog_test_reject_initial_visibility_state';
  const triggerName = 'trg_catalog_test_reject_initial_visibility_state';
  await activeObserver.query(
    `CREATE FUNCTION "${activePlan.schemaName}".${functionName}()
     RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       RAISE EXCEPTION 'controlled initial visibility state failure' USING ERRCODE = 'P0001';
     END $$`,
  );
  await activeObserver.query(
    `CREATE TRIGGER ${triggerName}
     BEFORE INSERT ON "${activePlan.schemaName}".catalog_course_public_visibility_states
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

function createPreInitialListingDataSource(options: IsolatedPostgresDatabaseOptions): DataSource {
  const source = createIdentityDataSource(options);
  if (!Array.isArray(source.options.migrations)) {
    throw new Error('Expected ordered identity migrations.');
  }
  const initialListingMigrationIndex = source.options.migrations.indexOf(
    AddCatalogInitialPublicListing1761091200000,
  );
  if (initialListingMigrationIndex < 0) {
    throw new Error('Expected registered initial public listing migration.');
  }
  return new DataSource({
    ...source.options,
    migrations: source.options.migrations.slice(0, initialListingMigrationIndex),
  });
}

function createPrePublicVisibilityDataSource(options: IsolatedPostgresDatabaseOptions): DataSource {
  const source = createIdentityDataSource(options);
  if (!Array.isArray(source.options.migrations)) {
    throw new Error('Expected ordered identity migrations.');
  }
  const visibilityMigrationIndex = source.options.migrations.indexOf(
    AddCatalogPublicVisibility1761177600000,
  );
  if (visibilityMigrationIndex < 0) {
    throw new Error('Expected registered public visibility migration.');
  }
  return new DataSource({
    ...source.options,
    migrations: source.options.migrations.slice(0, visibilityMigrationIndex),
  });
}

function createPreLaterRevisionDataSource(options: IsolatedPostgresDatabaseOptions): DataSource {
  const source = createIdentityDataSource(options);
  if (!Array.isArray(source.options.migrations)) {
    throw new Error('Expected ordered identity migrations.');
  }
  const laterMigrationIndex = source.options.migrations.indexOf(
    AddCatalogLaterRevisionPublicationHistory1761264000000,
  );
  if (laterMigrationIndex < 0) {
    throw new Error('Expected registered later revision migration.');
  }
  return new DataSource({
    ...source.options,
    migrations: source.options.migrations.slice(0, laterMigrationIndex),
  });
}

async function persistPrePublicVisibilityPublication(
  source: DataSource,
  draft: InitialCourseResponse,
  moderatorId: string,
  markerProven: boolean,
): Promise<void> {
  await source.transaction(async (manager) => {
    await manager.query(
      `UPDATE "${activePlan.schemaName}".catalog_courses
       SET current_published_revision_id = $2, current_initial_candidate_id = NULL,
           course_version = $3 WHERE id = $1`,
      [draft.courseId, draft.currentInitialCandidateId, draft.courseVersion + 1],
    );
    const history = await manager.query(
      `INSERT INTO "${activePlan.schemaName}".catalog_course_publication_history
       (course_id, published_revision_id, previous_published_revision_id, published_by_id, course_version)
       VALUES ($1, $2, NULL, $3, $4) RETURNING id`,
      [draft.courseId, draft.currentInitialCandidateId, moderatorId, draft.courseVersion + 1],
    );
    const historyId = history[0]?.id;
    if (markerProven && typeof historyId === 'string') {
      await manager.query(
        `INSERT INTO "${activePlan.schemaName}".catalog_course_public_listings
         (course_id, publication_history_id) VALUES ($1, $2)`,
        [draft.courseId, historyId],
      );
    }
  });
}

async function persistPreInitialListingPublication(
  source: DataSource,
  draft: InitialCourseResponse,
  moderatorId: string,
): Promise<void> {
  await source.transaction(async (manager) => {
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

/**
 * Seeds only rows expressible by the frozen pre-later schema. The current
 * application entity deliberately cannot target that schema after L1 fields
 * were added, so this fixture preserves an actual historical upgrade surface.
 */
async function seedPreLaterAcceptedInitial(
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
  ownerId: string,
): Promise<InitialCourseResponse> {
  const courseId = randomUUID();
  const revisionId = randomUUID();
  await source.transaction(async (manager) => {
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_courses
       (id, owner_id, current_initial_candidate_id, current_published_revision_id, course_version)
       VALUES ($1, $2, NULL, NULL, 0)`,
      [courseId, ownerId],
    );
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_course_revisions
       (id, course_id, revision_number, initial_generation, kind, lifecycle, title, description,
        price_amount, price_currency)
       VALUES ($1, $2, 1, 1, 'INITIAL', 'DRAFT', 'Historical initial draft', NULL, 0, 'USD')`,
      [revisionId, courseId],
    );
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_course_revision_lessons
       (id, course_revision_id, stable_lesson_id, title, lesson_order, content_provenance_id)
       VALUES ($1, $2, $3, 'Historical lesson', 0, NULL)`,
      [randomUUID(), revisionId, randomUUID()],
    );
    await manager.query(
      `UPDATE "${currentPlan.schemaName}".catalog_courses
       SET current_initial_candidate_id = $2 WHERE id = $1`,
      [courseId, revisionId],
    );
    await manager.query(
      `UPDATE "${currentPlan.schemaName}".catalog_course_revisions
       SET lifecycle = 'ACCEPTED' WHERE id = $1`,
      [revisionId],
    );
  });
  return { courseId, courseVersion: 0, currentInitialCandidateId: revisionId };
}

async function seedDuplicateHistoricalSelection(
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
): Promise<void> {
  const userId = randomUUID();
  const courseId = randomUUID();
  const revisionId = randomUUID();
  await source.transaction(async (manager) => {
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".identity_users
       (id, normalized_email, password_hash, created_at, updated_at)
       VALUES ($1, $2, 'historical', clock_timestamp(), clock_timestamp())`,
      [userId, `legacy-${randomUUID()}@example.test`],
    );
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_courses
       (id, owner_id, current_initial_candidate_id, current_published_revision_id, course_version)
       VALUES ($1, $2, NULL, NULL, 0)`,
      [courseId, userId],
    );
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_course_revisions
       (id, course_id, revision_number, initial_generation, kind, lifecycle, title, description,
        price_amount, price_currency)
       VALUES ($1, $2, 1, 1, 'INITIAL', 'ACCEPTED', 'Duplicate legacy', NULL, 0, 'USD')`,
      [revisionId, courseId],
    );
    await manager.query(
      `UPDATE "${currentPlan.schemaName}".catalog_courses
       SET current_published_revision_id = $2, course_version = 1 WHERE id = $1`,
      [courseId, revisionId],
    );
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_course_publication_history
       (course_id, published_revision_id, previous_published_revision_id, published_by_id, course_version)
       VALUES ($1, $2, NULL, $3, 1), ($1, $2, NULL, $3, 1)`,
      [courseId, revisionId, userId],
    );
  });
}

interface PreLaterP4Fixture {
  readonly courseId: string;
  readonly eventId: string;
  readonly historyId: string;
  readonly revisionId: string;
}

async function seedPreLaterP4Visibility(
  source: DataSource,
  currentPlan: IsolatedPostgresPlan,
): Promise<PreLaterP4Fixture> {
  const actorId = randomUUID();
  const courseId = randomUUID();
  const revisionId = randomUUID();
  const historyId = randomUUID();
  const eventId = randomUUID();
  await source.transaction(async (manager) => {
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".identity_users
       (id, normalized_email, password_hash, created_at, updated_at)
       VALUES ($1, $2, 'historical', clock_timestamp(), clock_timestamp())`,
      [actorId, `p4-${randomUUID()}@example.test`],
    );
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_courses
       (id, owner_id, current_initial_candidate_id, current_published_revision_id, course_version)
       VALUES ($1, $2, NULL, NULL, 0)`,
      [courseId, actorId],
    );
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_course_revisions
       (id, course_id, revision_number, initial_generation, kind, lifecycle, title, description,
        price_amount, price_currency)
       VALUES ($1, $2, 1, 1, 'INITIAL', 'DRAFT', 'P4 historical course', NULL, 0, 'USD')`,
      [revisionId, courseId],
    );
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_course_revision_lessons
       (id, course_revision_id, stable_lesson_id, title, lesson_order, content_provenance_id)
       VALUES ($1, $2, $3, 'P4 historical lesson', 0, NULL)`,
      [randomUUID(), revisionId, randomUUID()],
    );
    await manager.query(
      `UPDATE "${currentPlan.schemaName}".catalog_course_revisions
       SET lifecycle = 'ACCEPTED' WHERE id = $1`,
      [revisionId],
    );
    await manager.query(
      `UPDATE "${currentPlan.schemaName}".catalog_courses
       SET current_published_revision_id = $2, course_version = 1 WHERE id = $1`,
      [courseId, revisionId],
    );
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_course_publication_history
       (id, course_id, published_revision_id, previous_published_revision_id, published_by_id, course_version)
       VALUES ($1, $2, $3, NULL, $4, 1)`,
      [historyId, courseId, revisionId, actorId],
    );
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_course_public_listings
       (course_id, publication_history_id) VALUES ($1, $2)`,
      [courseId, historyId],
    );
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_course_public_visibility_events
       (id, course_id, actor_id, action, before_listing_state, before_listing_reason,
        before_restriction_scope, before_restriction_reason, after_listing_state, after_listing_reason,
        after_restriction_scope, after_restriction_reason, expected_course_version,
        resulting_course_version, affected_lesson_count, restriction_reason)
       VALUES ($1, $2, $3, 'UNLIST', 'LISTED', 'NONE', 'NONE', 'NONE', 'UNLISTED', 'OUTDATED',
        'NONE', 'NONE', 1, 2, 0, NULL)`,
      [eventId, courseId, actorId],
    );
    await manager.query(
      `UPDATE "${currentPlan.schemaName}".catalog_courses SET course_version = 2 WHERE id = $1`,
      [courseId],
    );
    await manager.query(
      `INSERT INTO "${currentPlan.schemaName}".catalog_course_public_visibility_states
       (course_id, listing_state, listing_reason, restriction_scope, restriction_reason,
        course_version, current_event_id, marker_history_id, source_kind)
       VALUES ($1, 'UNLISTED', 'OUTDATED', 'NONE', 'NONE', 2, $2, NULL, 'MODERATION_EVENT')`,
      [courseId, eventId],
    );
  });
  return { courseId, eventId, historyId, revisionId };
}

async function expectRevisionLifecycle(revisionId: string, lifecycle: string): Promise<void> {
  const rows = await activeObserver.query(
    `SELECT lifecycle FROM "${activePlan.schemaName}".catalog_course_revisions WHERE id = $1`,
    [revisionId],
  );
  expect(rows).toEqual([{ lifecycle }]);
}

async function expectReviewedRevision(revisionId: string, reviewerId: string): Promise<void> {
  const rows = await activeObserver.query(
    `SELECT lifecycle, reviewed_by_id FROM "${activePlan.schemaName}".catalog_course_revisions WHERE id = $1`,
    [revisionId],
  );
  expect(rows).toEqual([{ lifecycle: 'ACCEPTED', reviewed_by_id: reviewerId }]);
}

async function databaseBackendPid(runner: QueryRunner): Promise<number> {
  const rows = await runner.query('SELECT pg_backend_pid() AS pid');
  const pid = rows[0]?.pid;
  if (typeof pid !== 'number') throw new Error('Expected PostgreSQL backend PID.');
  return pid;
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

async function waitForObservedCourseLockWaiters(
  source: DataSource,
  lockerBackendPid: number,
  requiredWaiters: number,
): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const rows: CatalogLockActivityRow[] = await source.query(
      `SELECT pid, query, wait_event_type, pg_blocking_pids(pid) AS blocking_pids
       FROM pg_stat_activity
       WHERE datname = current_database() AND pid <> $1`,
      [lockerBackendPid],
    );
    const courseWaiters = rows.filter(
      (row) =>
        row.wait_event_type === 'Lock' &&
        isCatalogCourseForUpdateQuery(row.query) &&
        readBlockingPids(row.blocking_pids).length > 0,
    );
    if (
      courseWaiters.length >= requiredWaiters &&
      courseWaiters.every((row) => hasBlockingPathToLocker(row, rows, lockerBackendPid))
    ) {
      return;
    }
    await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  throw new Error(`Expected ${requiredWaiters} Course FOR UPDATE waiters chained to the locker.`);
}

function isCatalogCourseForUpdateQuery(query: unknown): boolean {
  if (typeof query !== 'string') return false;
  const normalized = query.replaceAll('"', '').replace(/\s+/g, ' ').toLowerCase();
  return normalized.includes('catalog_courses') && normalized.includes('for update');
}

function readBlockingPids(value: unknown): number[] {
  if (!Array.isArray(value) || !value.every((pid) => typeof pid === 'number')) return [];
  return value;
}

function hasBlockingPathToLocker(
  initialRow: CatalogLockActivityRow,
  rows: readonly CatalogLockActivityRow[],
  lockerBackendPid: number,
): boolean {
  const pending = [...readBlockingPids(initialRow.blocking_pids)];
  const visited = new Set<number>();
  while (pending.length > 0) {
    const pid = pending.pop();
    if (pid === undefined || visited.has(pid)) continue;
    if (pid === lockerBackendPid) return true;
    visited.add(pid);
    const blocker = rows.find((row) => row.pid === pid);
    if (blocker !== undefined) pending.push(...readBlockingPids(blocker.blocking_pids));
  }
  return false;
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
