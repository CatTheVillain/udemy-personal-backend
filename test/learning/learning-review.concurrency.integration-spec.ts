import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import type { Response, Test } from 'supertest';
import type { DataSource, EntityManager } from 'typeorm';

import { AppModule } from '../../src/app.module';
import { configureApplication } from '../../src/main';
import { startWriterTransaction } from '../fixtures/catalog-publication-lock.fixture';
import {
  authenticateLearningActor,
  awaitTestLatch,
  captureFor,
  publishInitialFixture,
  publishLaterFixture,
  restrictLearningCourse,
  startLearningApplication,
  startLearningDatabase,
  testLatch,
  type FixtureCapture,
  type FixtureCourse,
  type LearningDatabase,
} from './learning.fixture';
import {
  expectReviewProblem,
  getReview,
  grantReviewAcquisition,
  putReview,
  readReviews,
  REVIEW_TABLE,
  revokeReviewAcquisition,
} from './learning-review.fixture';

const REVIEW = { rating: 4, body: 'A checked learner review' };
const COURSE = 'catalog_courses';
const ENROLLMENT = 'learning_enrollments';
const REVOKE_BARRIER = 'blr_revoke_barrier';
const ADVISORY_LOCK = 'pg_advisory_xact_lock(61101, 12)';

describe('Private learner review PostgreSQL linearization', () => {
  let database: LearningDatabase;
  let app: INestApplication;

  beforeAll(async () => {
    database = await startLearningDatabase();
  });

  beforeEach(async () => {
    app = await startLearningApplication(database.source, AppModule, configureApplication);
    await app.listen(0, '127.0.0.1');
  });

  afterEach(async () => {
    await app?.close();
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await database?.close();
  });

  it.each(['revoke', 'restriction', 'grant'])(
    'LR-AC-04/06: a review holding its authorization locks serializes a real %s',
    async (operation) => {
      const { source, schema } = database;
      const actor = await authenticateLearningActor(app, source);
      const course = await publishInitialFixture(source, []);
      const capture = captureFor(actor.id, course);
      const nextCapture = captureFor(actor.id, course);
      const enrollment = await source.transaction((manager) =>
        grantReviewAcquisition(manager, capture),
      );

      // SHARE blocks review INSERT while leaving external durable reads available.
      const release = testLatch();
      const barrier = await startWriterTransaction(source, async (manager) => {
        await manager.query(`LOCK TABLE ${schema}.${REVIEW_TABLE} IN SHARE MODE`);
        await release.pause();
      });
      void barrier.promise.catch(() => undefined);
      let review: Promise<Response> | undefined;
      let competing: Promise<unknown> | undefined;
      try {
        await awaitTestLatch(release, barrier.promise);
        review = startRequest(putReview(app, actor, course.id, REVIEW));
        const reviewPid = await observedBlock(source, {
          blocker: barrier.pid,
          relation: REVIEW_TABLE,
          command: 'insert',
        });
        if (operation === 'revoke') {
          competing = revokeReviewAcquisition(app, capture);
          void competing.catch(() => undefined);
        } else {
          const writer = await startWriterTransaction(source, async (manager) => {
            if (operation === 'grant') return grantReviewAcquisition(manager, nextCapture);
            return restrictLearningCourse(manager, course);
          });
          competing = writer.promise;
          void competing.catch(() => undefined);
        }
        await observedBlock(source, {
          blocker: reviewPid,
          relation: operation === 'revoke' ? ENROLLMENT : COURSE,
          command: 'select',
        });
        expect(await readReviews(database, course.id)).toEqual([]);
        expect(await enrollmentState(database, capture)).toEqual([{ status: 'ACTIVE' }]);
        expect(await enrollmentState(database, nextCapture)).toEqual([]);
        release.release();
        const committed = await review;
        expect(committed.status).toBe(200);
        expect(committed.body.data).toMatchObject({ courseId: course.id, ...REVIEW });
        const competingOutcome = await competing;

        if (operation === 'revoke') {
          expect(competingOutcome).toEqual({ enrollmentId: enrollment, outcome: 'REVOKED' });
          expect(await enrollmentState(database, capture)).toEqual([{ status: 'REVOKED' }]);
        } else if (operation === 'grant') {
          expect(competingOutcome).toEqual(expect.any(String));
          expect(await enrollmentState(database, nextCapture)).toEqual([{ status: 'ACTIVE' }]);
        }
        expect(await readReviews(database, course.id)).toEqual([
          expect.objectContaining({
            learner_id: actor.id,
            rating: REVIEW.rating,
            body: REVIEW.body,
          }),
        ]);
        const prefill = await getReview(app, actor, course.id);
        if (operation === 'grant') {
          expect(prefill.status).toBe(200);
          expect(prefill.body).toEqual(committed.body);
        } else {
          expectReviewProblem(prefill, 'learning_review_not_allowed', [enrollment, REVIEW.body]);
        }
      } finally {
        release.release();
        await Promise.allSettled([barrier.promise, review, competing]);
      }
    },
  );

  it('LR-AC-04/06/07: a blocked private PUT times out and releases its Course and Enrollment locks', async () => {
    const { source, schema } = database;
    const actor = await authenticateLearningActor(app, source);
    const course = await publishInitialFixture(source, []);
    const firstCapture = captureFor(actor.id, course);
    const nextCapture = captureFor(actor.id, course);
    const enrollment = await source.transaction((manager) =>
      grantReviewAcquisition(manager, firstCapture),
    );

    const release = testLatch();
    const barrier = await startWriterTransaction(source, async (manager) => {
      await manager.query(`LOCK TABLE ${schema}.${REVIEW_TABLE} IN SHARE MODE`);
      await release.pause();
    });
    void barrier.promise.catch(() => undefined);
    let review: Promise<Response> | undefined;
    let revoke: Promise<unknown> | undefined;
    let grant: Promise<unknown> | undefined;
    try {
      await awaitTestLatch(release, barrier.promise);
      review = startRequest(putReview(app, actor, course.id, REVIEW));
      const reviewPid = await observedBlock(source, {
        blocker: barrier.pid,
        relation: REVIEW_TABLE,
        command: 'insert',
      });
      revoke = revokeReviewAcquisition(app, firstCapture);
      void revoke.catch(() => undefined);
      const next = await startWriterTransaction(source, (manager) =>
        grantReviewAcquisition(manager, nextCapture),
      );
      grant = next.promise;
      void grant.catch(() => undefined);
      await Promise.all([
        observedBlock(source, { blocker: reviewPid, relation: ENROLLMENT, command: 'select' }),
        observedBlock(source, {
          blocker: reviewPid,
          waiter: next.pid,
          relation: COURSE,
          command: 'select',
        }),
      ]);
      const response = await withinReviewLockDeadline(
        review,
        'Review INSERT was observed holding Course and Enrollment and returned no HTTP response',
      );
      expectReviewProblem(response, 'INTERNAL_ERROR', [REVIEW.body, enrollment, 'lock timeout']);
      await withinReviewLockDeadline(
        Promise.all([
          expect(revoke).resolves.toEqual({ enrollmentId: enrollment, outcome: 'REVOKED' }),
          expect(grant).resolves.toEqual(expect.any(String)),
        ]),
        'Competing revoke and grant did not finish while the review-table blocker remained held',
      );
      expect(await readReviews(database, course.id)).toEqual([]);
      expect(await enrollmentState(database, firstCapture)).toEqual([{ status: 'REVOKED' }]);
      expect(await enrollmentState(database, nextCapture)).toEqual([{ status: 'ACTIVE' }]);

      release.release();
      await barrier.promise;
      const saved = await putReview(app, actor, course.id, REVIEW).expect(200);
      expect(saved.body.data).toMatchObject({ courseId: course.id, ...REVIEW });
      expect(await readReviews(database, course.id)).toEqual([
        expect.objectContaining({ learner_id: actor.id, rating: REVIEW.rating, body: REVIEW.body }),
      ]);
    } finally {
      release.release();
      await Promise.allSettled([barrier.promise, review, revoke, grant]);
    }
  });

  it('LR-AC-04/06: mounted GET also holds Course and the eligible Enrollment before accessing the review', async () => {
    const { source, schema } = database;
    const actor = await authenticateLearningActor(app, source);
    const course = await publishInitialFixture(source, []);
    const capture = captureFor(actor.id, course);
    const nextCapture = captureFor(actor.id, course);
    await source.transaction((manager) => grantReviewAcquisition(manager, capture));
    const initial = await putReview(app, actor, course.id, REVIEW).expect(200);

    const release = testLatch();
    const barrier = await startWriterTransaction(source, async (manager) => {
      await manager.query(`LOCK TABLE ${schema}.${REVIEW_TABLE} IN ACCESS EXCLUSIVE MODE`);
      await release.pause();
    });
    void barrier.promise.catch(() => undefined);
    let review: Promise<Response> | undefined;
    let revoke: Promise<unknown> | undefined;
    let grant: Promise<unknown> | undefined;
    try {
      await awaitTestLatch(release, barrier.promise);
      review = startRequest(getReview(app, actor, course.id));
      const reviewPid = await observedBlock(source, {
        blocker: barrier.pid,
        relation: REVIEW_TABLE,
        command: 'select',
      });
      revoke = revokeReviewAcquisition(app, capture);
      void revoke.catch(() => undefined);
      await observedBlock(source, { blocker: reviewPid, relation: ENROLLMENT, command: 'select' });
      const next = await startWriterTransaction(source, (manager) =>
        grantReviewAcquisition(manager, nextCapture),
      );
      grant = next.promise;
      void grant.catch(() => undefined);
      await observedBlock(source, {
        blocker: reviewPid,
        waiter: next.pid,
        relation: COURSE,
        command: 'select',
      });
      release.release();
      const prefill = await review;
      expect(prefill.status).toBe(200);
      expect(prefill.body).toEqual(initial.body);
      await expect(revoke).resolves.toMatchObject({ outcome: 'REVOKED' });
      await expect(grant).resolves.toEqual(expect.any(String));
      expect(await enrollmentState(database, capture)).toEqual([{ status: 'REVOKED' }]);
      expect(await enrollmentState(database, nextCapture)).toEqual([{ status: 'ACTIVE' }]);
      expect((await getReview(app, actor, course.id).expect(200)).body).toEqual(initial.body);
      expect(await readReviews(database, course.id)).toHaveLength(1);
    } finally {
      release.release();
      await Promise.allSettled([barrier.promise, review, revoke, grant]);
    }
  });

  it('LR-AC-06: a restriction holding Course prevails over the waiting review PUT', async () => {
    const { source } = database;
    const actor = await authenticateLearningActor(app, source);
    const course = await publishInitialFixture(source, []);
    const capture = captureFor(actor.id, course);
    await source.transaction((manager) => grantReviewAcquisition(manager, capture));
    const release = testLatch();
    const restriction = await startWriterTransaction(source, async (manager) => {
      await restrictLearningCourse(manager, course);
      await release.pause();
    });
    void restriction.promise.catch(() => undefined);
    let review: Promise<Response> | undefined;
    try {
      await awaitTestLatch(release, restriction.promise);
      review = startRequest(putReview(app, actor, course.id, REVIEW));
      await observedBlock(source, {
        blocker: restriction.pid,
        relation: COURSE,
        command: 'select',
      });
      expect(await readReviews(database, course.id)).toEqual([]);
      release.release();
      await restriction.promise;
      expectReviewProblem(await review, 'learning_review_not_allowed', [REVIEW.body]);
      expect(await readReviews(database, course.id)).toEqual([]);
      expect(await enrollmentState(database, capture)).toEqual([{ status: 'ACTIVE' }]);
    } finally {
      release.release();
      await Promise.allSettled([restriction.promise, review]);
    }
  });

  it('LR-AC-03: an enrolled owner is rejected before accessing Enrollment or the review table', async () => {
    const { source, schema } = database;
    const owner = await authenticateLearningActor(app, source);
    const course = await publishInitialFixture(source, []);
    await source.query(`UPDATE ${schema}.${COURSE} SET owner_id = $2 WHERE id = $1`, [
      course.id,
      owner.id,
    ]);
    const capture = captureFor(owner.id, course);
    await source.transaction((manager) => grantReviewAcquisition(manager, capture));

    const release = testLatch();
    const barrier = await startWriterTransaction(source, async (manager) => {
      await manager.query(
        `LOCK TABLE ${schema}.${ENROLLMENT}, ${schema}.${REVIEW_TABLE} IN ACCESS EXCLUSIVE MODE`,
      );
      await release.pause();
    });
    void barrier.promise.catch(() => undefined);
    try {
      await awaitTestLatch(release, barrier.promise);
      const attempts = await Promise.all([
        startRequest(getReview(app, owner, course.id)),
        startRequest(putReview(app, owner, course.id, REVIEW)),
      ]);
      for (const denied of attempts) expectReviewProblem(denied, 'self_review_forbidden');
    } finally {
      release.release();
      await barrier.promise;
    }
    expect(await readReviews(database, course.id)).toEqual([]);
    expect(await enrollmentState(database, capture)).toEqual([{ status: 'ACTIVE' }]);
  });

  it('LR-AC-03/06: an out-of-band acquired revision change invalidates the enumerated candidate', async () => {
    const { source, schema } = database;
    const actor = await authenticateLearningActor(app, source);
    const course = await publishInitialFixture(source, []);
    const superseding = await publishLaterFixture(source, course, 'MINOR', []);
    const capture = captureFor(actor.id, course);
    const enrollment = await source.transaction((manager) =>
      grantReviewAcquisition(manager, capture),
    );
    const release = testLatch();
    // This fixture injects a persisted invariant violation. Normal grant/revoke never rewrite it.
    const corrupt = await startWriterTransaction(source, async (manager) => {
      await manager.query(
        `UPDATE ${schema}.${ENROLLMENT} SET acquired_course_revision_id = $2
          WHERE enrollment_id = $1`,
        [enrollment, superseding.revisionId],
      );
      await release.pause();
    });
    void corrupt.promise.catch(() => undefined);
    let review: Promise<Response> | undefined;
    try {
      await awaitTestLatch(release, corrupt.promise);
      review = startRequest(putReview(app, actor, course.id, REVIEW));
      await observedBlock(source, {
        blocker: corrupt.pid,
        relation: ENROLLMENT,
        command: 'select',
      });
      release.release();
      await corrupt.promise;
      expectReviewProblem(await review, 'learning_review_not_allowed', [enrollment, REVIEW.body]);
      expect(await readReviews(database, course.id)).toEqual([]);
      await expect(
        source.query(
          `SELECT status, acquired_course_revision_id AS revision FROM ${schema}.${ENROLLMENT}
             WHERE enrollment_id = $1`,
          [enrollment],
        ),
      ).resolves.toEqual([{ status: 'ACTIVE', revision: superseding.revisionId }]);
    } finally {
      release.release();
      await Promise.allSettled([corrupt.promise, review]);
    }
  });

  it.each(['no-alternate', 'corrupt-then-valid'])(
    'LR-AC-03/06: real revoke first forces an exact Enrollment recheck (%s)',
    async (scenario) => {
      const { source, schema } = database;
      const actor = await authenticateLearningActor(app, source);
      const course = await publishInitialFixture(source, []);
      const useAlternate = scenario === 'corrupt-then-valid';
      const firstCourse = useAlternate ? await unrecordedEarlierRevision(database, course) : course;
      const first = captureFor(actor.id, firstCourse);
      const alternate = useAlternate ? captureFor(actor.id, course) : undefined;
      const firstId = await source.transaction((manager) => grantReviewAcquisition(manager, first));
      const secondId =
        alternate === undefined
          ? undefined
          : await source.transaction((manager) => grantReviewAcquisition(manager, alternate));
      if (useAlternate) {
        // The bad Catalog result cannot be skipped while its exact Enrollment is still ACTIVE.
        expectReviewProblem(await getReview(app, actor, course.id), 'INTERNAL_ERROR', [
          firstId,
          firstCourse.revisionId,
        ]);
        expectReviewProblem(await putReview(app, actor, course.id, REVIEW), 'INTERNAL_ERROR');
        expect(await readReviews(database, course.id)).toEqual([]);
      }
      await installRevokeBarrier(database, firstId);
      const release = testLatch();
      const releaseAlternate = testLatch();
      let advisoryWriter: Promise<unknown> | undefined;
      let alternateWriter: Promise<unknown> | undefined;
      let revoke: Promise<unknown> | undefined;
      let review: Promise<Response> | undefined;
      try {
        const advisory = await startWriterTransaction(source, async (manager) => {
          await manager.query(`SELECT ${ADVISORY_LOCK}`);
          await release.pause();
        });
        advisoryWriter = advisory.promise;
        void advisoryWriter.catch(() => undefined);
        await awaitTestLatch(release, advisoryWriter);
        let alternatePid: number | undefined;
        if (secondId !== undefined) {
          const contender = await startWriterTransaction(source, async (manager) => {
            const rows: unknown = await manager.query(
              `SELECT enrollment_id FROM ${schema}.${ENROLLMENT} WHERE enrollment_id = $1 FOR UPDATE`,
              [secondId],
            );
            expect(rows).toEqual([{ enrollment_id: secondId }]);
            await releaseAlternate.pause();
          });
          alternateWriter = contender.promise;
          void alternateWriter.catch(() => undefined);
          await awaitTestLatch(releaseAlternate, alternateWriter);
          alternatePid = contender.pid;
        }
        revoke = revokeReviewAcquisition(app, first);
        void revoke.catch(() => undefined);
        const revokePid = await observedBlock(source, {
          blocker: advisory.pid,
          relation: ENROLLMENT,
          command: 'update',
        });
        // An independent ordinary read proves enumeration can still see ACTIVE here.
        expect(await enrollmentState(database, first)).toEqual([{ status: 'ACTIVE' }]);
        review = startRequest(putReview(app, actor, course.id, REVIEW));
        const reviewPid = await observedBlock(source, {
          blocker: revokePid,
          relation: ENROLLMENT,
          command: 'select',
        });
        expect(await readReviews(database, course.id)).toEqual([]);
        release.release();
        await expect(revoke).resolves.toEqual({ enrollmentId: firstId, outcome: 'REVOKED' });
        expect(await enrollmentState(database, first)).toEqual([{ status: 'REVOKED' }]);
        if (alternatePid === undefined || alternate === undefined) {
          expectReviewProblem(await review, 'learning_review_not_allowed', [firstId, REVIEW.body]);
          expect(await readReviews(database, course.id)).toEqual([]);
          return;
        }
        expect(
          await observedBlock(source, {
            blocker: alternatePid,
            waiter: reviewPid,
            relation: ENROLLMENT,
            command: 'select',
          }),
        ).toBe(reviewPid);
        expect(await readReviews(database, course.id)).toEqual([]);
        releaseAlternate.release();
        const committed = await review;
        expect(committed.status).toBe(200);
        expect(committed.body.data).toMatchObject({ courseId: course.id, ...REVIEW });
        expect(await enrollmentState(database, alternate)).toEqual([{ status: 'ACTIVE' }]);
        expect(await readReviews(database, course.id)).toEqual([
          expect.objectContaining({
            learner_id: actor.id,
            rating: REVIEW.rating,
            body: REVIEW.body,
          }),
        ]);
      } finally {
        release.release();
        releaseAlternate.release();
        await Promise.allSettled([advisoryWriter, alternateWriter, revoke, review]);
        await source.transaction(async (manager) => {
          await manager.query(`DROP TRIGGER ${REVOKE_BARRIER} ON ${schema}.${ENROLLMENT}`);
          await manager.query(`DROP FUNCTION ${schema}.${REVOKE_BARRIER}()`);
        });
      }
    },
  );
});

interface BlockExpectation {
  readonly blocker: number;
  readonly waiter?: number;
  readonly relation: string;
  readonly command: 'insert' | 'select' | 'update';
}

interface BlockedBackend {
  readonly pid: number;
}

// Each round waits for an actual database observation. Time only bounds failed reachability.
async function observedBlock(source: DataSource, edge: BlockExpectation): Promise<number> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const rows: readonly BlockedBackend[] = await source.query(
      `SELECT DISTINCT activity.pid
         FROM pg_stat_activity activity
         JOIN pg_locks waiting ON waiting.pid = activity.pid
         JOIN pg_class relation ON relation.oid = waiting.relation
        WHERE activity.datname = current_database()
          AND activity.wait_event_type = 'Lock'
          AND $1::integer = ANY(pg_blocking_pids(activity.pid))
          AND ($2::integer IS NULL OR activity.pid = $2)
          AND relation.relname = $3
          AND starts_with(lower(activity.query), $4)`,
      [edge.blocker, edge.waiter ?? null, edge.relation, edge.command],
    );
    const match = rows[0];
    if (match !== undefined) {
      expect(match.pid).not.toBe(edge.blocker);
      return match.pid;
    }
  }
  throw new Error(
    `PostgreSQL did not report ${edge.command} on ${edge.relation} waiting for PID ${edge.blocker}.`,
  );
}

function startRequest(operation: Test): Promise<Response> {
  const running = Promise.resolve(operation.timeout({ deadline: 15000 }));
  void running.catch(() => undefined);
  return running;
}

async function withinReviewLockDeadline<Result>(
  operation: Promise<Result>,
  failure: string,
): Promise<Result> {
  const deadlineMs = 5_000;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${failure} within ${deadlineMs} ms.`)), deadlineMs);
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

interface EnrollmentState {
  readonly status: string;
}

async function enrollmentState(
  database: LearningDatabase,
  acquisition: FixtureCapture,
): Promise<readonly EnrollmentState[]> {
  return database.source.query(
    `SELECT status FROM ${database.schema}.${ENROLLMENT} WHERE acquisition_id = $1`,
    [acquisition.acquisitionId],
  );
}

async function installRevokeBarrier(
  database: LearningDatabase,
  enrollmentId: string,
): Promise<void> {
  const { schema, source } = database;
  await source.transaction(async (manager) => {
    await manager.query(
      `CREATE FUNCTION ${schema}.${REVOKE_BARRIER}() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
           PERFORM ${ADVISORY_LOCK};
           RETURN NEW;
         END;
         $$`,
    );
    await manager.query(
      `CREATE TRIGGER ${REVOKE_BARRIER} AFTER UPDATE ON ${schema}.${ENROLLMENT}
         FOR EACH ROW WHEN (NEW.enrollment_id = '${enrollmentId}'::uuid AND NEW.status = 'REVOKED')
         EXECUTE FUNCTION ${schema}.${REVOKE_BARRIER}()`,
    );
  });
}

async function unrecordedEarlierRevision(
  database: LearningDatabase,
  course: FixtureCourse,
): Promise<FixtureCourse> {
  // A v4 UUID with these first groups sorts before the random published revision.
  const revisionId = '00000000-0000-4000-8000-000000000000';
  const { schema, source } = database;
  expect(revisionId < course.revisionId).toBe(true);
  await source.transaction(async (manager: EntityManager) => {
    await manager.query(
      `INSERT INTO ${schema}.catalog_course_revisions
         (id, course_id, revision_number, kind, lifecycle, source_revision_id, base_course_version,
          minor_lineage_root_revision_id, title, price_amount, price_currency)
       VALUES ($1, $2, $3, 'MINOR', 'ACCEPTED', $4, $5, $6, 'Unrecorded Learning fixture', 1000, 'USD')`,
      [revisionId, course.id, course.version + 1, course.revisionId, course.version, course.rootId],
    );
    await manager.query(
      `INSERT INTO ${schema}.catalog_course_revision_membership_seals (course_revision_id) VALUES ($1)`,
      [revisionId],
    );
  });
  return { ...course, revisionId, lessons: [] };
}
