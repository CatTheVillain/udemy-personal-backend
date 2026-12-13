import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { DataSource, type QueryRunner } from 'typeorm';

import { AppModule } from '../../src/app.module';
import { configureApplication } from '../../src/main';
import { CatalogDirectFreeOfferUnavailableError } from '../../src/modules/catalog/application/contracts/catalog-direct-free-offer.contracts';
import { CatalogMediaBindingUnavailableError } from '../../src/modules/catalog/application/contracts/catalog-media-binding.contracts';
import { TypeOrmCatalogDirectFreeOfferRepository } from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-catalog-direct-free-offer.repository';
import { TypeOrmCatalogLearningSnapshotFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-learning-snapshot.factory';
import { TypeOrmCatalogMediaBindingFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-media-binding.factory';
import {
  insertBindingCourse,
  insertMediaAssociation,
  newBindingLesson,
  promoteFile,
} from '../catalog/catalog-media-binding.fixture';
import {
  type AcceptedCatalogInitialFixture,
  prepareAcceptedCatalogLater,
  publishCatalogLaterWithManager,
} from '../fixtures/catalog-publication-lock.fixture';
import {
  acquireDirectFree,
  DIRECT_FREE_REQUEST_TABLE,
  expectDirectFreeProblem,
  observeDirectFreeRows,
  publishDirectFreeCourse,
} from './learning-direct-free.fixture';
import { grantReviewAcquisition, revokeReviewAcquisition } from './learning-review.fixture';
import {
  authenticateLearningActor,
  beforeRunnerQuery,
  type FixtureCapture,
  type LearningDatabase,
  startLearningApplication,
  startLearningDatabase,
} from './learning.fixture';

interface TracedStatement {
  readonly runner: QueryRunner;
  readonly sql: string;
}

interface TerminalControl {
  readonly course: AcceptedCatalogInitialFixture;
  readonly learnerId: string;
  readonly enrollmentId: string;
  readonly key: string;
}

describe('BDF-001 direct-free mounted transaction', () => {
  let database: LearningDatabase;
  let app: INestApplication;

  beforeAll(async () => {
    database = await startLearningDatabase();
  });

  beforeEach(async () => {
    // Each stock AppModule fixture derives its own throttle keys. Cases can authenticate fresh
    // actors without exhausting the ordinary Identity budget of a previous case.
    app = await startLearningApplication(database.source, AppModule, configureApplication);
    await app.listen(0, '127.0.0.1');
  });

  afterEach(async () => {
    try {
      await app?.close();
    } finally {
      jest.restoreAllMocks();
    }
  });

  afterAll(async () => {
    await database?.close();
  });

  it('DF-AC-02/03/05: binds the actual offer, seal and writes to one transaction and replays the committed original after repricing', async () => {
    const { schema, source } = database;
    const learner = await authenticateLearningActor(app, source);
    const independent = await authenticateLearningActor(app, source);
    const later = await prepareAcceptedCatalogLater(source, schema.slice(1, -1), 25);
    const other = await publishDirectFreeCourse(database);
    const key = randomUUID();
    const trace = traceDirectFreeSql(app);
    const offerFactory = jest.spyOn(TypeOrmCatalogLearningSnapshotFactory, 'withManager');
    const sealFactory = jest.spyOn(TypeOrmCatalogMediaBindingFactory, 'withManager');
    const resolve = jest.spyOn(TypeOrmCatalogDirectFreeOfferRepository.prototype, 'resolve');
    try {
      const first = await acquireDirectFree(app, learner, later.courseId, key).expect(201);
      const id: unknown = first.body.data.enrollmentTarget;
      expect(typeof id).toBe('string');
      const offerManager = offerFactory.mock.calls[0]?.[0];
      const sealManager = sealFactory.mock.calls[0]?.[0];
      expect(offerManager).toBeDefined();
      expect(sealManager).toBe(offerManager);
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(resolve).toHaveBeenCalledWith({ courseId: later.courseId, learnerId: learner.id });
      const statements = trace.statements
        .filter(({ runner }) => runner === offerManager?.queryRunner)
        .map(({ sql }) => sql);
      expectInOrder(statements, [
        /^set local lock_timeout\s*=\s*'3s'/u,
        /pg_advisory_xact_lock/u,
        new RegExp(
          `^select[\\s\\S]+from\\s+${schema.slice(1, -1)}\\.catalog_courses[\\s\\S]+for update`,
          'u',
        ),
        /insert into .*catalog_media_binding_seals/u,
        /insert into .*learning_enrollments/u,
        new RegExp(`insert into .*${DIRECT_FREE_REQUEST_TABLE}`, 'u'),
        /^commit$/u,
      ]);
      expect(statements.filter(isTerminalRead)).toHaveLength(2);
      await expect(observeDirectFreeRows(database, learner.id)).resolves.toEqual([
        [
          {
            enrollment_id: id,
            course_id: later.courseId,
            acquired_course_revision_id: later.publishedRevisionId,
            status: 'ACTIVE',
            direct_free_origin_key: key,
            captured_order_id: null,
            captured_attempt_reservation_id: null,
            captured_at: null,
            revocation_source_order_id: null,
            revocation_source_event_id: null,
            revoked_at: null,
          },
        ],
        [
          {
            idempotency_key: key,
            course_id: later.courseId,
            acquired_course_revision_id: later.publishedRevisionId,
            enrollment_id: id,
            outcome: 'CREATED',
          },
        ],
      ]);
      await expect(sealRows(database, later.publishedRevisionId)).resolves.toEqual([
        { membership_count: 1, binding_count: 0, absence_count: 1 },
      ]);
      await expect(
        source.query(`SELECT
           (SELECT count(*)::int FROM ${schema}.commerce_orders) AS orders,
           (SELECT count(*)::int FROM ${schema}.commerce_receipts) AS receipts,
           (SELECT count(*)::int FROM ${schema}.commerce_outbox_events) AS outbox,
           (SELECT count(*)::int FROM ${schema}.commerce_funding_accounts) AS funding`),
      ).resolves.toEqual([{ orders: 0, receipts: 0, outbox: 0, funding: 0 }]);

      await source.transaction((manager) => publishCatalogLaterWithManager(manager, later));
      resolve.mockClear();
      sealFactory.mockClear();
      const replay = await acquireDirectFree(app, learner, later.courseId, key).expect(200);
      expect(replay.body).toEqual(first.body);
      const conflicting = await acquireDirectFree(app, learner, other.courseId, key);
      expectDirectFreeProblem(conflicting, 409, 'direct_free_idempotency_conflict');
      expect(resolve).not.toHaveBeenCalled();
      expect(sealFactory).not.toHaveBeenCalled();

      const isolated = await acquireDirectFree(app, independent, other.courseId, key).expect(201);
      expect(isolated.body.data).toMatchObject({ courseId: other.courseId, outcome: 'CREATED' });
      expect(isolated.body.data.enrollmentTarget).not.toBe(id);
      expect(resolve).toHaveBeenCalledWith({ courseId: other.courseId, learnerId: independent.id });
    } finally {
      trace.restore();
      resolve.mockRestore();
      offerFactory.mockRestore();
      sealFactory.mockRestore();
    }
  });

  it('DF-AC-03/05: rechecks an exact key after a real NO_OFFER and aborts before that recheck on typed Catalog failure', async () => {
    const learner = await authenticateLearningActor(app, database.source);
    const paid = await publishDirectFreeCourse(database, 20);
    const alternate = await publishDirectFreeCourse(database);
    const enrollmentId = await database.source.transaction((manager) =>
      grantReviewAcquisition(manager, paidFixture(learner.id, paid)),
    );
    const trace = traceDirectFreeSql(app);
    const prototype = TypeOrmCatalogDirectFreeOfferRepository.prototype;
    const realResolve = prototype.resolve;
    const resolve = jest.spyOn(prototype, 'resolve');
    try {
      const absentKey = randomUUID();
      const denied = await acquireDirectFree(app, learner, paid.courseId, absentKey);
      expectDirectFreeProblem(denied, 404, 'RESOURCE_NOT_FOUND');
      expect(trace.statements.filter(({ sql }) => isTerminalRead(sql))).toHaveLength(2);

      for (const requested of [paid, alternate]) {
        const key = randomUUID();
        trace.statements.length = 0;
        resolve.mockImplementationOnce(async function (
          this: TypeOrmCatalogDirectFreeOfferRepository,
          input,
        ) {
          const result = await realResolve.call(this, input);
          // Each observer control omits only the advisory-key protocol. The database still enforces
          // exact target and outcome. Alternate request resolves through a real ordinary denial.
          expect(result.kind).toBe('NO_OFFER');
          await insertAlternateTerminal(database, {
            course: paid,
            learnerId: learner.id,
            enrollmentId,
            key,
          });
          return result;
        });
        if (requested === alternate) {
          await database.source.query(
            `UPDATE ${database.schema}.catalog_courses SET current_published_revision_id = NULL WHERE id = $1`,
            [alternate.courseId],
          );
        }
        const response = await acquireDirectFree(app, learner, requested.courseId, key);
        expect(trace.statements.filter(({ sql }) => isTerminalRead(sql))).toHaveLength(2);
        if (requested === paid) {
          expect(response.status).toBe(200);
          expect(response.body).toEqual({
            data: {
              enrollmentTarget: enrollmentId,
              courseId: paid.courseId,
              acquiredCourseRevisionId: paid.revisionId,
              outcome: 'ALREADY_ENROLLED',
            },
          });
        } else {
          expectDirectFreeProblem(response, 409, 'direct_free_idempotency_conflict');
        }
      }
      trace.statements.length = 0;
      const previous = await observeDirectFreeRows(database, learner.id);
      resolve.mockRejectedValueOnce(new CatalogDirectFreeOfferUnavailableError());
      const failed = await acquireDirectFree(app, learner, paid.courseId);
      expectDirectFreeProblem(failed, 503, 'direct_free_temporarily_unavailable');
      expect(trace.statements.filter(({ sql }) => isTerminalRead(sql))).toHaveLength(1);
      expect(trace.statements.some(({ sql }) => sql === 'rollback')).toBe(true);
      await expect(observeDirectFreeRows(database, learner.id)).resolves.toEqual(previous);
    } finally {
      trace.restore();
      resolve.mockRestore();
    }
  });

  it('DF-AC-02/03: rolls back speculative free target and first seal when another producer occupies the terminal key', async () => {
    const learner = await authenticateLearningActor(app, database.source);
    const course = await publishDirectFreeCourse(database);
    const capture = paidFixture(learner.id, course);
    const enrollmentId = await database.source.transaction((manager) =>
      grantReviewAcquisition(manager, capture),
    );
    await revokeReviewAcquisition(app, capture);
    const preexisting = await observeDirectFreeRows(database, learner.id);
    const key = randomUUID();
    let contenders = 0;
    const trace = traceDirectFreeSql(app, async (sql) => {
      if (!sql.startsWith('insert into ') || !sql.includes(DIRECT_FREE_REQUEST_TABLE)) return;
      contenders++;
      await insertAlternateTerminal(database, { course, learnerId: learner.id, enrollmentId, key });
    });
    try {
      const unavailable = await acquireDirectFree(app, learner, course.courseId, key);
      expectDirectFreeProblem(unavailable, 503, 'direct_free_temporarily_unavailable');
      expect(contenders).toBe(1);
      expectInOrder(
        trace.statements.map(({ sql }) => sql),
        [
          /insert into .*catalog_media_binding_seals/u,
          /insert into .*learning_enrollments/u,
          new RegExp(`insert into .*${DIRECT_FREE_REQUEST_TABLE}`, 'u'),
          /^rollback$/u,
        ],
      );
      await expect(observeDirectFreeRows(database, learner.id)).resolves.toEqual([
        preexisting[0],
        [
          {
            idempotency_key: key,
            course_id: course.courseId,
            acquired_course_revision_id: course.revisionId,
            enrollment_id: enrollmentId,
            outcome: 'ALREADY_ENROLLED',
          },
        ],
      ]);
      await expect(sealRows(database, course.revisionId)).resolves.toEqual([]);
    } finally {
      trace.restore();
    }
    const revoked = await acquireDirectFree(app, learner, course.courseId, key);
    expectDirectFreeProblem(revoked, 409, 'direct_free_acquisition_revoked');
    const fresh = await acquireDirectFree(app, learner, course.courseId).expect(201);
    expect(fresh.body.data.enrollmentTarget).not.toBe(enrollmentId);
  });

  it('DF-AC-02: rolls back real NOT_READY, then commits a READY binding and reuses its seal for a new learner', async () => {
    const { schema, source } = database;
    const learner = await authenticateLearningActor(app, source);
    const other = await authenticateLearningActor(app, source);
    const pending = newBindingLesson('VIDEO');
    const course = await insertBindingCourse(database, [pending]);
    await insertMediaAssociation(database, course, pending);
    await source.transaction(async (manager) => {
      await manager.query(
        `INSERT INTO ${schema}.catalog_course_public_listings (course_id, publication_history_id)
         SELECT course_id, id FROM ${schema}.catalog_course_publication_history WHERE course_id = $1`,
        [course.courseId],
      );
      await manager.query(
        `INSERT INTO ${schema}.catalog_course_public_visibility_states
          (course_id, listing_state, listing_reason, restriction_scope, restriction_reason,
           course_version, marker_history_id, source_kind)
         SELECT course_id, 'LISTED', 'NONE', 'NONE', 'NONE', 1, publication_history_id, 'INITIAL_MARKER'
           FROM ${schema}.catalog_course_public_listings WHERE course_id = $1`,
        [course.courseId],
      );
    });
    const key = randomUUID();
    const notReady = await acquireDirectFree(app, learner, course.courseId, key);
    expectDirectFreeProblem(notReady, 503, 'direct_free_temporarily_unavailable');
    await expect(observeDirectFreeRows(database, learner.id)).resolves.toEqual([[], []]);
    await expect(sealRows(database, course.catalogSnapshotId)).resolves.toEqual([]);

    await promoteFile(database, pending);
    await acquireDirectFree(app, learner, course.courseId, key).expect(201);
    await acquireDirectFree(app, other, course.courseId, key).expect(201);
    await expect(sealRows(database, course.catalogSnapshotId)).resolves.toEqual([
      { membership_count: 1, binding_count: 1, absence_count: 0 },
    ]);
    await expect(
      source.query(
        `SELECT stable_lesson_id FROM ${schema}.catalog_media_bindings WHERE catalog_snapshot_id = $1`,
        [course.catalogSnapshotId],
      ),
    ).resolves.toEqual([{ stable_lesson_id: pending.stableLessonId }]);
  });

  it('DF-AC-02/03: confirms a real deferred COMMIT failure rolls back the first seal, grant and terminal row before responding', async () => {
    const learner = await authenticateLearningActor(app, database.source);
    const { courseId, revisionId } = await publishDirectFreeCourse(database);
    const { schema, source } = database;
    const key = randomUUID();
    // The synthetic trigger redirects a CREATED insert to a legal ALREADY_ENROLLED row. The
    // INSERT succeeds and returns its target; PostgreSQL must reject the unmatched grant on COMMIT.
    await source.query(
      `CREATE FUNCTION ${schema}.bdf_te_incomplete_origin() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF NEW.outcome = 'CREATED' THEN NEW.outcome := 'ALREADY_ENROLLED'; END IF;
         RETURN NEW;
       END $$`,
    );
    const trace = traceDirectFreeSql(app);
    try {
      await source.query(
        `CREATE TRIGGER bdf_te_incomplete_origin BEFORE INSERT ON ${schema}.${DIRECT_FREE_REQUEST_TABLE}
         FOR EACH ROW EXECUTE FUNCTION ${schema}.bdf_te_incomplete_origin()`,
      );
      const failed = await acquireDirectFree(app, learner, courseId, key);
      expectDirectFreeProblem(failed, 503, 'direct_free_temporarily_unavailable');
      expect(failed.text).not.toContain('fk_learning_enrollment_df_created_request');
      expectInOrder(
        trace.statements.map(({ sql }) => sql),
        [
          /insert into .*catalog_media_binding_seals/u,
          /insert into .*learning_enrollments/u,
          new RegExp(`insert into .*${DIRECT_FREE_REQUEST_TABLE}`, 'u'),
          /^commit$/u,
          /^rollback$/u,
        ],
      );
      await expect(observeDirectFreeRows(database, learner.id)).resolves.toEqual([[], []]);
      await expect(sealRows(database, revisionId)).resolves.toEqual([]);
    } finally {
      trace.restore();
      await source.query(
        `DROP TRIGGER IF EXISTS bdf_te_incomplete_origin ON ${schema}.${DIRECT_FREE_REQUEST_TABLE}`,
      );
      await source.query(`DROP FUNCTION ${schema}.bdf_te_incomplete_origin()`);
    }
    await acquireDirectFree(app, learner, courseId, key).expect(201);
  });

  it('DF-AC-02/05: maps a typed CMB collaborator fault after rollback and redacts an unexpected cause', async () => {
    const learner = await authenticateLearningActor(app, database.source);
    const { courseId, revisionId } = await publishDirectFreeCourse(database);
    const factory = TypeOrmCatalogMediaBindingFactory.withManager;
    const seal = jest.spyOn(TypeOrmCatalogMediaBindingFactory, 'withManager');
    const key = randomUUID();
    try {
      seal.mockImplementationOnce((manager) => {
        const scope = factory(manager);
        jest
          .spyOn(scope.sealService, 'sealForAcquisition')
          .mockRejectedValueOnce(new CatalogMediaBindingUnavailableError('REPOSITORY_FAILURE'));
        return scope;
      });
      const unavailable = await acquireDirectFree(app, learner, courseId, key);
      expectDirectFreeProblem(unavailable, 503, 'direct_free_temporarily_unavailable');
      expect(unavailable.text).not.toContain('REPOSITORY_FAILURE');
      expect(seal.mock.calls[0]?.[0].queryRunner?.isTransactionActive).toBe(false);

      const secret = 'SYNTHETIC_BDF_CMB_UNEXPECTED_CAUSE';
      seal.mockImplementationOnce(() => {
        throw new Error(secret);
      });
      const failed = await acquireDirectFree(app, learner, courseId, key);
      expectDirectFreeProblem(failed, 500, 'INTERNAL_ERROR');
      expect(failed.text).not.toContain(secret);
      await expect(observeDirectFreeRows(database, learner.id)).resolves.toEqual([[], []]);
      await expect(sealRows(database, revisionId)).resolves.toEqual([]);
    } finally {
      seal.mockRestore();
    }
    await acquireDirectFree(app, learner, courseId, key).expect(201);
  });
});

interface Trace {
  readonly statements: TracedStatement[];
  restore(): void;
}

function traceDirectFreeSql(
  app: INestApplication,
  before: (sql: string) => Promise<void> = async () => undefined,
): Trace {
  const source = app.get(DataSource);
  const create = source.createQueryRunner.bind(source);
  const statements: TracedStatement[] = [];
  const observations: jest.SpyInstance[] = [];
  const factory = jest.spyOn(source, 'createQueryRunner').mockImplementation((mode) => {
    const runner = create(mode);
    // A real PostgreSQL statement always executes. Observe normalized issued SQL and, only in the
    // explicit competing-writer control, pause before the statement to commit the competing row.
    observations.push(
      beforeRunnerQuery(runner, async (sql) => {
        const normalized = sql.trim();
        statements.push({ runner, sql: normalized });
        await before(normalized);
      }),
    );
    return runner;
  });
  return {
    statements,
    restore: (): void => {
      factory.mockRestore();
      for (const observation of observations) observation.mockRestore();
    },
  };
}

function isTerminalRead(sql: string): boolean {
  return sql.startsWith('select ') && sql.includes(DIRECT_FREE_REQUEST_TABLE);
}

function expectInOrder(statements: readonly string[], matchers: readonly RegExp[]): void {
  let last = -1;
  for (const pattern of matchers) {
    const match = statements.findIndex((sql, index) => index > last && pattern.test(sql));
    if (match === -1)
      throw new Error(`Missing ordered SQL pattern: ${pattern.source}\n${statements.join('\n')}`);
    last = match;
  }
}

function paidFixture(learnerId: string, course: AcceptedCatalogInitialFixture): FixtureCapture {
  return {
    learnerId,
    courseId: course.courseId,
    acquiredCourseRevisionId: course.revisionId,
    acquisitionId: randomUUID(),
    capturedOrderId: randomUUID(),
    capturedAttemptReservationId: randomUUID(),
    capturedAt: '2026-12-12T00:00:00.123Z',
  };
}

async function insertAlternateTerminal(
  database: LearningDatabase,
  control: TerminalControl,
): Promise<void> {
  await database.source.query(
    `INSERT INTO ${database.schema}.${DIRECT_FREE_REQUEST_TABLE}
      (learner_id, idempotency_key, course_id, acquired_course_revision_id, enrollment_id, outcome)
     VALUES ($1, $2, $3, $4, $5, 'ALREADY_ENROLLED')`,
    [
      control.learnerId,
      control.key,
      control.course.courseId,
      control.course.revisionId,
      control.enrollmentId,
    ],
  );
}

async function sealRows(database: LearningDatabase, revisionId: string): Promise<unknown> {
  return database.source.query(
    `SELECT membership_count, binding_count, absence_count FROM ${database.schema}.catalog_media_binding_seals
      WHERE catalog_snapshot_id = $1`,
    [revisionId],
  );
}
