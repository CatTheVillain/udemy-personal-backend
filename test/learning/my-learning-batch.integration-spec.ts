import type { INestApplication } from '@nestjs/common';
import request, { type Response } from 'supertest';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { DataSource } from 'typeorm';

import { AppModule } from '../../src/app.module';
import { configureApplication } from '../../src/main';
import { TypeOrmCatalogAuthoringRepository } from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-catalog-authoring.repository';
import { TypeOrmEffectiveMinorRevisionRepository } from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-effective-minor-revision.repository';
import {
  REVOKE_ACQUISITION_ACCESS_PORT,
  type RevokeAcquisitionAccessPort,
} from '../../src/modules/learning/application/contracts/revoke-acquisition.contracts';
import {
  backendPid,
  prepareAcceptedCatalogLater,
  publishCatalogLaterWithManager,
  startWriterTransaction,
  type AcceptedCatalogLaterFixture,
} from '../fixtures/catalog-publication-lock.fixture';
import { MyLearningService } from '../../src/modules/learning/application/services/my-learning.service';
import { TypeOrmLearningTransactionAdapter } from '../../src/modules/learning/infrastructure/persistence/typeorm-learning-transaction.adapter';
import {
  authenticateLearningActor,
  awaitTestLatch,
  captureFor,
  expectDatabaseBlock,
  insertIdentity,
  publishInitialFixture,
  publishLaterFixture,
  restrictLearningCourse,
  type FixtureCapture,
  type FixtureCourse,
  startLearningApplication,
  startLearningDatabase,
  testLatch,
  withIdentity,
  type LearningActor,
  type LearningDatabase,
} from './learning.fixture';
import {
  ACQUIRED_LOCK,
  COURSE_LOCK,
  ENROLLMENT_LOCK,
  expectBatchMissWithPositive,
  expectExactScalarRecheck,
  expectPositiveBatchPair,
  expectRecursiveCurrentSelection,
  grantLearningFixture,
  holdEnrollmentWrites,
  isBatchProof,
  isRecursiveCurrentSelection,
  isScalarCurrentSelection,
  isScalarProof,
  learningFixtureLesson,
  ownedAttemptRunners,
  pointAtPriorRevision,
  publishIneligibleCurrentRevision,
  reportLearningStatementTrace,
  setLearningPageOrder,
  statementsForAttempt,
  traceLearningStatements,
  type LearningListStatement,
} from './my-learning-batch.fixture';

describe('My Learning publication proof batches on PostgreSQL', () => {
  let database: LearningDatabase;
  let app: INestApplication;

  beforeAll(async () => {
    database = await startLearningDatabase();
    await expect(database.source.query('SHOW server_version_num')).resolves.toEqual([
      { server_version_num: '180004' },
    ]);
  });

  beforeEach(async () => {
    // Each scenario uses the real authentication quota with a fresh app instance.
    app = await startLearningApplication(database.source, AppModule, configureApplication);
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

  it('batch contract: reads one positive publication-proof family after the first acquired lock', async () => {
    const { source, schema } = database;
    const actorId = await insertIdentity(source.manager, schema);
    const otherActor = await insertIdentity(source.manager, schema);
    const courses = (
      await Promise.all([
        publishInitialFixture(source, [learningFixtureLesson()]),
        publishInitialFixture(source, [learningFixtureLesson()]),
      ])
    ).sort((left, right) => left.id.localeCompare(right.id));
    const [first, second] = courses;
    if (first === undefined || second === undefined) throw new Error('Expected two Courses.');
    const firstTarget = await grantLearningFixture(source, captureFor(actorId, first));
    const samePairTarget = await grantLearningFixture(source, captureFor(actorId, first));
    const secondTarget = await grantLearningFixture(source, captureFor(actorId, second));
    const foreignCourse = await publishInitialFixture(source, [learningFixtureLesson()]);
    await grantLearningFixture(source, captureFor(otherActor, foreignCourse));
    const pageOrder = [secondTarget, samePairTarget, firstTarget];
    for (const [index, target] of pageOrder.entries()) {
      await source.query(
        `UPDATE ${schema}.learning_enrollments SET updated_at = $2 WHERE enrollment_id = $1`,
        [target, new Date(Date.UTC(2026, 1, 1, 0, 0, 3 - index))],
      );
    }
    const service = new MyLearningService(new TypeOrmLearningTransactionAdapter(source));
    const trace = traceLearningStatements(source);
    try {
      const result = await service.list({ actorId, page: 1, limit: 3 });
      expect(result.totalItems).toBe(3);
      expect(result.items.map((row) => row.enrollmentTarget)).toEqual(pageOrder);
      expect(result.items.map((row) => row.acquiredCourseRevisionId)).toEqual([
        second.revisionId,
        first.revisionId,
        first.revisionId,
      ]);
      expect(result.items.every((row) => row.accessState === 'AVAILABLE')).toBe(true);

      const statements = trace.statements;
      const locks = statements.filter(({ sql }) => /\bfor (?:update|share)\b/u.test(sql));
      expect(locks).toHaveLength(21);
      for (const [index, target] of [samePairTarget, firstTarget, secondTarget].entries()) {
        const course = index === 2 ? second : first;
        const group = locks.slice(index * 7, (index + 1) * 7);
        expect(
          group.map(({ sql }) =>
            /\bfor share of listing\b/u.test(sql)
              ? /\bfrom\s+\S+\.(catalog_course_public_listings)\s+listing\b/u.exec(sql)?.[1]
              : /\bfrom\s+\S+\.(\w+)\b/u.exec(sql)?.[1],
          ),
        ).toEqual([
          'catalog_courses',
          'catalog_course_public_visibility_states',
          'catalog_course_publication_history',
          'catalog_course_public_listings',
          'catalog_course_revisions',
          'catalog_course_revision_lessons',
          'learning_enrollments',
        ]);
        expect(
          group.map(({ sql }) => /\bfor (update|share(?: of listing)?)\b/u.exec(sql)?.[1]),
        ).toEqual(['update', 'update', 'share', 'share of listing', 'share', 'share', 'update']);
        for (const offset of [0, 1, 2, 3, 4]) {
          expect(group[offset]?.parameters).toContain(course.id);
        }
        expect(group[4]?.parameters).toEqual(
          expect.arrayContaining([course.revisionId, 'ACCEPTED']),
        );
        expect(group[5]?.parameters).toContain(course.revisionId);
        expect(group[6]?.parameters).toEqual(expect.arrayContaining([actorId, target]));
      }
      expect(new Set(statements.map(({ runner }) => runner)).size).toBe(1);
      expect(statements[0]?.sql).toBe('start transaction');
      expect(statements.at(-1)?.sql).toBe('commit');

      const batches = statements.filter(isBatchProof);
      expect(batches).toHaveLength(1);
      const batch = batches[0];
      if (batch === undefined) throw new Error('Expected one proof batch.');
      expect(batch.sql).not.toMatch(/\bfor (?:update|share)\b/u);
      expect(batch.sql).toMatch(/\$1\b/u);
      expect(batch.parameters.flat().toSorted()).toEqual(
        [first.id, first.revisionId, second.id, second.revisionId].sort(),
      );
      const acceptedLock = locks[4];
      if (acceptedLock === undefined) throw new Error('Expected first accepted acquired lock.');
      expect(statements.indexOf(batch)).toBe(statements.indexOf(acceptedLock) + 1);
      expect(statements.filter(isScalarProof)).toHaveLength(0);
    } finally {
      trace.restore();
    }
  });

  describe.each([
    { arm: 'compatibility', requireWitness: false },
    { arm: 'witness contract', requireWitness: true },
  ])('current selection ($arm)', ({ requireWitness }) => {
    it('authorizes the four equal-ID publication kinds after the original locks', async () => {
      const { source, schema } = database;
      const actor = await authenticateLearningActor(app, source);
      const [initial, minorRoot, additiveRoot, substantialRoot] = await Promise.all([
        publishInitialFixture(source, [learningFixtureLesson()]),
        publishInitialFixture(source, [learningFixtureLesson()]),
        publishInitialFixture(source, [learningFixtureLesson()]),
        publishInitialFixture(source, [learningFixtureLesson()]),
      ]);
      const [minor, additive, substantial] = await Promise.all([
        publishLaterFixture(source, minorRoot, 'MINOR', minorRoot.lessons),
        publishLaterFixture(source, additiveRoot, 'ADDITIVE', [learningFixtureLesson()]),
        publishLaterFixture(source, substantialRoot, 'SUBSTANTIAL', [learningFixtureLesson()]),
      ]);
      const lockOrder = [initial, minor, additive, substantial].sort((left, right) =>
        left.id.localeCompare(right.id),
      );
      const rows = [];
      for (const course of lockOrder) {
        rows.push({
          course,
          target: await grantLearningFixture(source, captureFor(actor.id, course)),
        });
      }
      const pageOrder = rows.toReversed();
      await setLearningPageOrder(
        source,
        schema,
        pageOrder.map(({ target }) => target),
      );

      const trace = traceLearningStatements(app.get(DataSource));
      try {
        const response = await readLearningPage(app, actor);
        expect(response.status).toBe(200);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.body.meta).toEqual({
          currentPage: 1,
          itemsPerPage: 10,
          totalItems: 4,
          totalPages: 1,
        });
        const pageLink = '/api/v1/learning?page=1&limit=10';
        expect(response.body.links).toEqual({ current: pageLink, first: pageLink, last: pageLink });
        expect(response.body.data).toEqual(
          pageOrder.map(({ course, target }, index) => ({
            enrollmentTarget: target,
            courseId: course.id,
            acquiredCourseRevisionId: course.revisionId,
            authorizedContentRevisionId: course.revisionId,
            accessState: 'AVAILABLE',
            restrictionNotice: null,
            updatedAt: new Date(Date.UTC(2026, 1, 1, 0, 0, pageOrder.length - index)).toISOString(),
          })),
        );

        const runners = ownedAttemptRunners(trace, actor.id);
        expect(runners).toHaveLength(1);
        const statements = statementsForAttempt(trace, runners[0]);
        expect(statements.at(-1)?.sql).toBe('commit');
        const current = statements.filter(
          (statement) =>
            isRecursiveCurrentSelection(statement) || isScalarCurrentSelection(statement),
        );
        expect(current).toHaveLength(rows.length);
        const batch = statements.find(isBatchProof);
        if (requireWitness) {
          expect(statements.filter(isBatchProof)).toHaveLength(1);
          expect(batch?.completedAt).toBeDefined();
          expect(statements.filter(isScalarProof)).toHaveLength(0);
        }
        for (const [index, { course, target }] of rows.entries()) {
          const selection = current[index];
          if (selection === undefined || selection.completedAt === undefined)
            throw new Error('Expected the completed current selection.');
          expect(selection.parameters).toEqual(
            isScalarCurrentSelection(selection)
              ? [course.id, course.revisionId]
              : [course.revisionId, course.revisionId],
          );
          if (isScalarCurrentSelection(selection)) {
            expect(selection.sql).not.toMatch(/\bfor (?:update|share)\b/u);
            expect(selection.result).toEqual([
              { selectedCourseId: course.id, selectedRevisionId: course.revisionId },
            ]);
          }
          const courseLock = statements.find(
            ({ sql, parameters }) => COURSE_LOCK.test(sql) && parameters.includes(course.id),
          );
          const acquiredLock = statements.find(
            ({ sql, parameters }) =>
              ACQUIRED_LOCK.test(sql) &&
              parameters.includes(course.id) &&
              parameters.includes(course.revisionId) &&
              parameters.includes('ACCEPTED'),
          );
          const lessonLock = statements.find(
            ({ sql, parameters }) =>
              /\bfrom\s+\S+\.catalog_course_revision_lessons\b[\s\S]*\bfor share\s*$/u.test(sql) &&
              parameters.includes(course.revisionId),
          );
          const enrollmentLock = statements.find(
            ({ sql, parameters }) =>
              ENROLLMENT_LOCK.test(sql) &&
              parameters.includes(actor.id) &&
              parameters.includes(target),
          );
          if (
            courseLock?.completedAt === undefined ||
            acquiredLock?.completedAt === undefined ||
            lessonLock?.completedAt === undefined ||
            enrollmentLock?.completedAt === undefined
          )
            throw new Error(
              'Expected completed keyed Course, acquired revision, lesson and Enrollment locks.',
            );
          expect(courseLock.completedAt).toBeLessThan(acquiredLock.completedAt);
          expect(acquiredLock.completedAt).toBeLessThan(selection.completedAt);
          expect(selection.completedAt).toBeLessThan(lessonLock.completedAt);
          expect(lessonLock.completedAt).toBeLessThan(enrollmentLock.completedAt);
          if (requireWitness) {
            expect(batch?.completedAt).toBeLessThan(selection.completedAt);
            expectPositiveBatchPair(batch, course.id, course.revisionId);
          }
        }
        reportLearningStatementTrace('four equal-ID publication kinds', statements);
        if (requireWitness) {
          expect(statements.filter(isScalarCurrentSelection)).toHaveLength(rows.length);
          expect(statements.filter(isRecursiveCurrentSelection)).toHaveLength(0);
        }
      } finally {
        trace.restore();
      }
    });

    it.each([
      { scenario: 'latest publication selects a different revision', futureLatest: false },
      { scenario: 'latest matching publication exceeds the Course version', futureLatest: true },
    ])('denies an equal-ID pointer when $scenario', async ({ scenario, futureLatest }) => {
      const { source, schema } = database;
      const actor = await authenticateLearningActor(app, source);
      const [healthy, acquired] = await orderedInitialCourses(source);
      const current = await publishLaterFixture(source, acquired, 'MINOR', acquired.lessons);
      const healthyTarget = await grantLearningFixture(source, captureFor(actor.id, healthy));
      const deniedTarget = await grantLearningFixture(source, captureFor(actor.id, acquired));
      await setLearningPageOrder(source, schema, [healthyTarget, deniedTarget]);
      await pointAtPriorRevision(source, schema, acquired, current, futureLatest);
      const lockedVersion = futureLatest ? acquired.version : current.version;
      await expect(
        source.query(
          `SELECT history.course_version, history.published_revision_id, course.current_published_revision_id,
                 course.course_version AS locked_version
           FROM ${schema}.catalog_course_publication_history history
           JOIN ${schema}.catalog_courses course ON course.id = history.course_id
           WHERE course.id = $1
           ORDER BY history.course_version`,
          [acquired.id],
        ),
      ).resolves.toEqual([
        {
          course_version: acquired.version,
          published_revision_id: acquired.revisionId,
          current_published_revision_id: acquired.revisionId,
          locked_version: lockedVersion,
        },
        {
          course_version: current.version,
          published_revision_id: current.revisionId,
          current_published_revision_id: acquired.revisionId,
          locked_version: lockedVersion,
        },
        ...(futureLatest
          ? [
              {
                course_version: current.version + 1,
                published_revision_id: acquired.revisionId,
                current_published_revision_id: acquired.revisionId,
                locked_version: lockedVersion,
              },
            ]
          : []),
      ]);

      const trace = traceLearningStatements(app.get(DataSource));
      try {
        expectSafeListFailure(await readLearningPage(app, actor));
        const runners = ownedAttemptRunners(trace, actor.id);
        expect(runners).toHaveLength(1);
        const statements = statementsForAttempt(trace, runners[0]);
        const currentSelection = statements.find(
          (statement) =>
            (isScalarCurrentSelection(statement) || isRecursiveCurrentSelection(statement)) &&
            statement.parameters.includes(acquired.revisionId),
        );
        const acceptedLock = statements.find(
          ({ sql, parameters }) =>
            ACQUIRED_LOCK.test(sql) &&
            parameters.includes(acquired.id) &&
            parameters.includes(acquired.revisionId) &&
            parameters.includes('ACCEPTED'),
        );
        expect(acceptedLock?.completedAt).toBeDefined();
        expect(currentSelection?.completedAt).toBeGreaterThan(
          acceptedLock?.completedAt ?? Infinity,
        );
        expect(currentSelection?.result).toEqual([]);
        expect(statements.at(-1)?.sql).toBe('rollback');
        expect(
          statements.some(
            ({ sql, parameters }) => ENROLLMENT_LOCK.test(sql) && parameters.includes(deniedTarget),
          ),
        ).toBe(false);
        expect(
          statements.some(
            ({ sql, parameters }) =>
              ENROLLMENT_LOCK.test(sql) && parameters.includes(healthyTarget),
          ),
        ).toBe(true);
        reportLearningStatementTrace(scenario, statements);
        if (requireWitness) {
          expect(currentSelection).toBeDefined();
          expect(currentSelection !== undefined && isScalarCurrentSelection(currentSelection)).toBe(
            true,
          );
          expect(currentSelection?.parameters).toEqual([acquired.id, acquired.revisionId]);
          const batch = statements.find(isBatchProof);
          expectPositiveBatchPair(batch, acquired.id, acquired.revisionId);
          expect(batch?.completedAt).toBeLessThan(acceptedLock?.completedAt ?? 0);
          expect(statements.filter(isScalarProof)).toHaveLength(0);
        }
      } finally {
        trace.restore();
      }
    });
  });

  it('preserves access with a null current pointer after acquired proof', async () => {
    const { source, schema } = database;
    const actor = await authenticateLearningActor(app, source);
    const [healthy, acquired] = await orderedInitialCourses(source);
    const healthyTarget = await grantLearningFixture(source, captureFor(actor.id, healthy));
    const acquiredTarget = await grantLearningFixture(source, captureFor(actor.id, acquired));
    await setLearningPageOrder(source, schema, [acquiredTarget, healthyTarget]);
    await source.query(
      `UPDATE ${schema}.catalog_courses SET current_published_revision_id = NULL WHERE id = $1`,
      [acquired.id],
    );

    const trace = traceLearningStatements(app.get(DataSource));
    try {
      const response = await readLearningPage(app, actor);
      expect(response.status).toBe(200);
      expect(response.body.meta.totalItems).toBe(2);
      expect(response.body.data).toEqual([
        expect.objectContaining({
          enrollmentTarget: acquiredTarget,
          acquiredCourseRevisionId: acquired.revisionId,
          authorizedContentRevisionId: acquired.revisionId,
          accessState: 'AVAILABLE',
        }),
        expect.objectContaining({ enrollmentTarget: healthyTarget, accessState: 'AVAILABLE' }),
      ]);
      const [runner] = ownedAttemptRunners(trace, actor.id);
      const statements = statementsForAttempt(trace, runner);
      const allSelections = statements.filter(
        (statement) =>
          isRecursiveCurrentSelection(statement) || isScalarCurrentSelection(statement),
      );
      expect(allSelections).toHaveLength(1);
      expect(allSelections[0]?.parameters).toContain(healthy.revisionId);
      if ('hasCurrentSelection' in TypeOrmEffectiveMinorRevisionRepository.prototype)
        expectPositiveBatchPair(statements.find(isBatchProof), acquired.id, acquired.revisionId);
      expect(statements.at(-1)?.sql).toBe('commit');
      reportLearningStatementTrace('null current pointer after acquired proof', statements);
    } finally {
      trace.restore();
    }
  });

  it('rejects non-ACCEPTED or foreign current revision bindings', async () => {
    const { source, schema } = database;
    const actor = await authenticateLearningActor(app, source);
    const [valid, initial] = await orderedInitialCourses(source);
    const draft = await publishIneligibleCurrentRevision(source, schema, initial, 'DRAFT');
    const validTarget = await grantLearningFixture(source, captureFor(actor.id, valid));
    const deniedTarget = await grantLearningFixture(source, captureFor(actor.id, draft));
    await setLearningPageOrder(source, schema, [validTarget, deniedTarget]);
    await expect(
      source.query(
        `UPDATE ${schema}.catalog_courses SET current_published_revision_id = $2 WHERE id = $1`,
        [draft.id, valid.revisionId],
      ),
    ).rejects.toMatchObject({ driverError: { code: '23503' } });

    const trace = traceLearningStatements(app.get(DataSource));
    try {
      expectSafeListFailure(await readLearningPage(app, actor));
      const [runner] = ownedAttemptRunners(trace, actor.id);
      const statements = statementsForAttempt(trace, runner);
      const acquiredLock = statements.find(
        ({ sql, parameters }) =>
          ACQUIRED_LOCK.test(sql) &&
          parameters.includes(draft.id) &&
          parameters.includes(draft.revisionId) &&
          parameters.includes('ACCEPTED'),
      );
      expect(acquiredLock?.completedAt).toBeDefined();
      expect(
        statements.filter(isScalarCurrentSelection).map(({ parameters }) => parameters),
      ).toEqual([[valid.id, valid.revisionId]]);
      expect(statements.at(-1)?.sql).toBe('rollback');
      reportLearningStatementTrace('non-ACCEPTED acquired lock boundary', statements);
    } finally {
      trace.restore();
    }

    const directTrace = traceLearningStatements(source);
    try {
      await source.transaction(async (manager) => {
        const repository = new TypeOrmEffectiveMinorRevisionRepository(manager);
        const hasSelection: unknown = Reflect.get(repository, 'hasCurrentSelection');
        if (typeof hasSelection !== 'function')
          throw new Error('Expected the current-selection witness.');
        const bindings = [
          [valid.id, valid.revisionId],
          [draft.id, draft.revisionId],
          [draft.id, valid.revisionId],
        ];
        const witnessed = [];
        for (const binding of bindings) {
          const result: unknown = Reflect.apply(hasSelection, repository, binding);
          if (!(result instanceof Promise)) throw new Error('Expected an asynchronous witness.');
          witnessed.push(await result);
        }
        expect(witnessed).toEqual([true, false, false]);
      });
      const selections = directTrace.statements.filter(isScalarCurrentSelection);
      expect(selections.map(({ parameters }) => parameters)).toEqual([
        [valid.id, valid.revisionId],
        [draft.id, draft.revisionId],
        [draft.id, valid.revisionId],
      ]);
      expect(selections.map(({ result }) => result)).toEqual([
        [{ selectedCourseId: valid.id, selectedRevisionId: valid.revisionId }],
        [],
        [],
      ]);
      reportLearningStatementTrace('direct witness binding controls', directTrace.statements);
    } finally {
      directTrace.restore();
    }
  });

  it('rejects a pending publication kind despite a matching witness pair', async () => {
    const { source, schema } = database;
    const actor = await authenticateLearningActor(app, source);
    const [healthy, initial] = await orderedInitialCourses(source);
    const pending = await publishIneligibleCurrentRevision(
      source,
      schema,
      initial,
      'PENDING_LATER',
    );
    const healthyTarget = await grantLearningFixture(source, captureFor(actor.id, healthy));
    const deniedTarget = await grantLearningFixture(source, captureFor(actor.id, pending));
    await setLearningPageOrder(source, schema, [healthyTarget, deniedTarget]);

    const trace = traceLearningStatements(app.get(DataSource));
    try {
      expectSafeListFailure(await readLearningPage(app, actor));
      const [runner] = ownedAttemptRunners(trace, actor.id);
      const statements = statementsForAttempt(trace, runner);
      const acceptedLock = statements.find(
        ({ sql, parameters }) =>
          ACQUIRED_LOCK.test(sql) &&
          parameters.includes(pending.id) &&
          parameters.includes(pending.revisionId) &&
          parameters.includes('ACCEPTED'),
      );
      const batch = statements.find(isBatchProof);
      expectPositiveBatchPair(batch, pending.id, pending.revisionId);
      const current = statements.find(
        (statement) =>
          isScalarCurrentSelection(statement) &&
          statement.parameters[0] === pending.id &&
          statement.parameters[1] === pending.revisionId,
      );
      expect(acceptedLock?.completedAt).toBeDefined();
      expect(current?.completedAt).toBeGreaterThan(acceptedLock?.completedAt ?? Infinity);
      expect(current?.result).toEqual([]);
      expect(statements.at(-1)?.sql).toBe('rollback');
      reportLearningStatementTrace('pending kind exact-pair denial', statements);
    } finally {
      trace.restore();
    }
  });

  describe.each([
    { arm: 'compatibility', requireBatch: false },
    { arm: 'batch contract', requireBatch: true },
  ])('$arm publication fallback', ({ requireBatch }) => {
    it('rechecks the exact missing pair after a production publication commits', async () => {
      const { source, schema } = database;
      const actor = await authenticateLearningActor(app, source);
      const [first, later] = await orderedPublishableCourses(database);
      const healthy = captureFor(actor.id, acquisitionOf(first, first.publishedRevisionId));
      const pending = captureFor(actor.id, acquisitionOf(later, later.revisionId));
      const healthyTarget = await grantLearningFixture(source, healthy);
      const pendingTarget = await grantLearningFixture(source, pending);
      await setLearningPageOrder(source, schema, [pendingTarget, healthyTarget]);

      const held = testLatch();
      const writer = await startWriterTransaction(source, async (manager) => {
        const published = await publishCatalogLaterWithManager(manager, later);
        expect(published).toBe(later.revisionId);
        await held.pause();
      });
      void writer.promise.catch(() => undefined);
      const trace = traceLearningStatements(app.get(DataSource));
      let listed: Promise<Response> | undefined;
      try {
        await awaitTestLatch(held, writer.promise);
        listed = readLearningPage(app, actor);
        void listed.catch(() => undefined);
        const readerPid = await expectDatabaseBlock(source, null, writer.pid, COURSE_LOCK);
        const [runner] = ownedAttemptRunners(trace, actor.id);
        const statements = statementsForAttempt(trace, runner);
        const waiting = statements.find(
          ({ sql, parameters }) => COURSE_LOCK.test(sql) && parameters.includes(later.courseId),
        );
        expect(waiting?.completedAt).toBeUndefined();
        expect(waiting?.parameters).toEqual([later.courseId]);
        expect(statements.some(({ sql }) => sql === 'commit')).toBe(false);
        if (requireBatch) {
          expectBatchMissWithPositive(
            statements,
            [first.publishedRevisionId],
            later.courseId,
            later.revisionId,
          );
        }

        held.release();
        await writer.promise;
        const response = await listed;
        expect(response.status).toBe(200);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.body.meta.totalItems).toBe(2);
        expect(response.body.data).toEqual([
          expect.objectContaining({
            enrollmentTarget: pendingTarget,
            courseId: later.courseId,
            acquiredCourseRevisionId: later.revisionId,
            authorizedContentRevisionId: later.revisionId,
            accessState: 'AVAILABLE',
          }),
          expect.objectContaining({ enrollmentTarget: healthyTarget, accessState: 'AVAILABLE' }),
        ]);
        const completed = statementsForAttempt(trace, runner);
        expect(completed.at(-1)?.sql).toBe('commit');
        expectExactScalarRecheck(completed, later.courseId, later.revisionId, 1);
        expectRecursiveCurrentSelection(completed, later.revisionId, later.revisionId);
        reportLearningStatementTrace('publication commit between batch and scalar', completed);
        await expect(
          source.query(
            `SELECT history.transition_kind, enrollment.status, enrollment.acquired_course_revision_id
             FROM ${schema}.catalog_course_publication_history history
             JOIN ${schema}.learning_enrollments enrollment ON enrollment.course_id = history.course_id
             WHERE history.published_revision_id = $1 AND enrollment.enrollment_id = $2`,
            [later.revisionId, pendingTarget],
          ),
        ).resolves.toEqual([
          {
            transition_kind: 'LATER_PUBLICATION',
            status: 'ACTIVE',
            acquired_course_revision_id: later.revisionId,
          },
        ]);
        process.stdout.write(
          JSON.stringify({
            schedule: 'publication-before-list-course-lock',
            readerPid,
            writerPid: writer.pid,
            relation: 'catalog_courses',
            key: later.courseId,
            mode: 'FOR UPDATE',
            releaseOrder: ['writer commit', 'reader commit'],
            status: response.status,
          }) + '\n',
        );
      } finally {
        held.release();
        await Promise.allSettled([writer.promise, listed]);
        trace.restore();
      }
    });

    it('rejects the still-unpublished pair despite a positive for the same Course', async () => {
      const { source, schema } = database;
      const actor = await authenticateLearningActor(app, source);
      const [first, later] = await orderedPublishableCourses(database);
      const healthyTarget = await grantLearningFixture(
        source,
        captureFor(actor.id, acquisitionOf(first, first.publishedRevisionId)),
      );
      const nearbyTarget = await grantLearningFixture(
        source,
        captureFor(actor.id, acquisitionOf(later, later.publishedRevisionId)),
      );
      const missingTarget = await grantLearningFixture(
        source,
        captureFor(actor.id, acquisitionOf(later, later.revisionId)),
      );
      await setLearningPageOrder(source, schema, [nearbyTarget, missingTarget, healthyTarget]);

      const trace = traceLearningStatements(app.get(DataSource));
      try {
        const response = await readLearningPage(app, actor);
        expectSafeListFailure(response);
        const attempts = ownedAttemptRunners(trace, actor.id);
        expect(attempts).toHaveLength(1);
        expect(attempts[0]?.isReleased).toBe(true);
        const statements = statementsForAttempt(trace, attempts[0]);
        expect(statements.at(-1)?.sql).toBe('rollback');
        expectExactScalarRecheck(statements, later.courseId, later.revisionId, 0);
        if (requireBatch) {
          expectBatchMissWithPositive(
            statements,
            [first.publishedRevisionId, later.publishedRevisionId],
            later.courseId,
            later.revisionId,
          );
        }
        await expect(
          source.query(
            `SELECT published_revision_id FROM ${schema}.catalog_course_publication_history
             WHERE course_id = $1 ORDER BY course_version`,
            [later.courseId],
          ),
        ).resolves.toEqual([{ published_revision_id: later.publishedRevisionId }]);
        await expect(
          source.query(
            `SELECT status, acquired_course_revision_id FROM ${schema}.learning_enrollments
             WHERE enrollment_id = $1`,
            [missingTarget],
          ),
        ).resolves.toEqual([{ status: 'ACTIVE', acquired_course_revision_id: later.revisionId }]);
        reportLearningStatementTrace('exact missing pair with nearby positive', statements);
        const safeBody = JSON.stringify(response.body);
        for (const id of [actor.id, nearbyTarget, missingTarget, later.revisionId])
          expect(safeBody).not.toContain(id);
      } finally {
        trace.restore();
      }
    });
  });

  it('waits for production rollback and reads the restored MINOR lineage', async () => {
    const { source, schema } = database;
    const actor = await authenticateLearningActor(app, source);
    const [first, later] = await orderedPublishableCourses(database);
    await source.transaction((manager) => publishCatalogLaterWithManager(manager, later));
    const retained = captureFor(actor.id, acquisitionOf(later, later.publishedRevisionId));
    const target = await grantLearningFixture(source, retained);
    await grantLearningFixture(
      source,
      captureFor(actor.id, acquisitionOf(first, first.publishedRevisionId)),
    );
    const beforeTrace = traceLearningStatements(app.get(DataSource));
    try {
      const before = await readLearningPage(app, actor);
      expect(before.status).toBe(200);
      expect(before.body.data).toContainEqual(
        expect.objectContaining({
          enrollmentTarget: target,
          authorizedContentRevisionId: later.revisionId,
        }),
      );
      const [beforeRunner] = ownedAttemptRunners(beforeTrace, actor.id);
      const beforeStatements = statementsForAttempt(beforeTrace, beforeRunner);
      expectRecursiveCurrentSelection(
        beforeStatements,
        later.publishedRevisionId,
        later.revisionId,
      );
      if ('hasCurrentSelection' in TypeOrmEffectiveMinorRevisionRepository.prototype)
        expectPositiveBatchPair(
          beforeStatements.find(isBatchProof),
          later.courseId,
          later.publishedRevisionId,
        );
      reportLearningStatementTrace('unequal selection before rollback', beforeStatements);
    } finally {
      beforeTrace.restore();
    }

    const held = testLatch();
    const writer = await startWriterTransaction(source, async (manager) => {
      const reverted = await new TypeOrmCatalogAuthoringRepository(manager).rollbackMinor({
        actorId: later.moderatorId,
        courseId: later.courseId,
        revisionId: later.revisionId,
        expectedCourseVersion: 2,
        reason: 'Revert original test correction.',
      });
      expect(reverted.kind).toBe('rolled_back');
      await held.pause();
    });
    void writer.promise.catch(() => undefined);
    const trace = traceLearningStatements(app.get(DataSource));
    let listed: Promise<Response> | undefined;
    try {
      await awaitTestLatch(held, writer.promise);
      listed = readLearningPage(app, actor);
      void listed.catch(() => undefined);
      const readerPid = await expectDatabaseBlock(source, null, writer.pid, COURSE_LOCK);
      const [runner] = ownedAttemptRunners(trace, actor.id);
      const statements = statementsForAttempt(trace, runner);
      expectWaitingKey(statements, COURSE_LOCK, later.courseId);

      held.release();
      await writer.promise;
      const result = await listed;
      expect(result.status).toBe(200);
      expect(result.body.meta.totalItems).toBe(2);
      expect(result.body.data).toContainEqual(
        expect.objectContaining({
          enrollmentTarget: target,
          courseId: later.courseId,
          acquiredCourseRevisionId: later.publishedRevisionId,
          authorizedContentRevisionId: later.publishedRevisionId,
          accessState: 'AVAILABLE',
        }),
      );
      expect(statementsForAttempt(trace, runner).at(-1)?.sql).toBe('commit');
      await expect(
        source.query(
          `SELECT current_published_revision_id FROM ${schema}.catalog_courses WHERE id = $1`,
          [later.courseId],
        ),
      ).resolves.toEqual([{ current_published_revision_id: later.publishedRevisionId }]);
      await expect(
        source.query(
          `SELECT published_revision_id, previous_published_revision_id, transition_kind
           FROM ${schema}.catalog_course_publication_history WHERE course_id = $1 AND course_version = 3`,
          [later.courseId],
        ),
      ).resolves.toEqual([
        {
          published_revision_id: later.publishedRevisionId,
          previous_published_revision_id: later.revisionId,
          transition_kind: 'ROLLBACK',
        },
      ]);
      await expectEnrollmentBinding(database, retained, target, 'ACTIVE');
      const completed = statementsForAttempt(trace, runner);
      if ('hasCurrentSelection' in TypeOrmEffectiveMinorRevisionRepository.prototype) {
        expectPositiveBatchPair(
          completed.find(isBatchProof),
          later.courseId,
          later.publishedRevisionId,
        );
        const courseLock = completed.find(
          ({ sql, parameters }) => COURSE_LOCK.test(sql) && parameters.includes(later.courseId),
        );
        const acquiredLock = completed.find(
          ({ sql, parameters }) =>
            ACQUIRED_LOCK.test(sql) &&
            parameters.includes(later.courseId) &&
            parameters.includes(later.publishedRevisionId) &&
            parameters.includes('ACCEPTED'),
        );
        const witness = completed.find(
          (statement) =>
            isScalarCurrentSelection(statement) && statement.parameters[0] === later.courseId,
        );
        expect(courseLock?.completedAt).toBeDefined();
        expect(acquiredLock?.completedAt).toBeGreaterThan(courseLock?.completedAt ?? Infinity);
        expect(witness?.completedAt).toBeGreaterThan(acquiredLock?.completedAt ?? Infinity);
        expect(witness?.parameters).toEqual([later.courseId, later.publishedRevisionId]);
        expect(witness?.result).toEqual([
          { selectedCourseId: later.courseId, selectedRevisionId: later.publishedRevisionId },
        ]);
      }
      reportLearningStatementTrace('rollback writer first', completed);
      reportWait('rollback', readerPid, writer.pid, 'catalog_courses', later.courseId);
    } finally {
      held.release();
      await Promise.allSettled([writer.promise, listed]);
      trace.restore();
    }
  });

  it('makes a production restriction wait for the reader before publishing its new notice', async () => {
    const { source, schema } = database;
    const actor = await authenticateLearningActor(app, source);
    const [first, later] = await orderedInitialCourses(source);
    const target = await grantLearningFixture(source, captureFor(actor.id, first));
    const laterTarget = await grantLearningFixture(source, captureFor(actor.id, later));
    await setLearningPageOrder(source, schema, [laterTarget, target]);

    const held = testLatch();
    const blocker = await startWriterTransaction(source, async (manager) => {
      await manager.query(`SELECT id FROM ${schema}.catalog_courses WHERE id = $1 FOR UPDATE`, [
        later.id,
      ]);
      await held.pause();
    });
    void blocker.promise.catch(() => undefined);
    const trace = traceLearningStatements(app.get(DataSource));
    let listed: Promise<Response> | undefined;
    let moderation: Promise<void> | undefined;
    try {
      await awaitTestLatch(held, blocker.promise);
      listed = readLearningPage(app, actor);
      void listed.catch(() => undefined);
      const readerPid = await expectDatabaseBlock(source, null, blocker.pid, COURSE_LOCK);
      const [runner] = ownedAttemptRunners(trace, actor.id);
      const statements = statementsForAttempt(trace, runner);
      expectWaitingKey(statements, COURSE_LOCK, later.id);
      expect(
        statements.find(
          ({ sql, parameters }) =>
            sql.includes('catalog_course_public_visibility_states') &&
            sql.endsWith('for update') &&
            parameters.includes(first.id),
        )?.completedAt,
      ).toBeDefined();

      const writer = await startWriterTransaction(source, (manager) =>
        restrictLearningCourse(manager, first),
      );
      moderation = writer.promise;
      void moderation.catch(() => undefined);
      expect(await expectDatabaseBlock(source, writer.pid, readerPid, COURSE_LOCK)).toBe(
        writer.pid,
      );
      held.release();
      await blocker.promise;
      const response = await listed;
      await moderation;
      expect(response.status).toBe(200);
      expect(response.body.meta.totalItems).toBe(2);
      expect(response.body.data).toEqual([
        expect.objectContaining({ enrollmentTarget: laterTarget, accessState: 'AVAILABLE' }),
        expect.objectContaining({
          enrollmentTarget: target,
          accessState: 'AVAILABLE',
          restrictionNotice: null,
        }),
      ]);
      expect(statementsForAttempt(trace, runner).at(-1)?.sql).toBe('commit');
      await expect(
        source.query(
          `SELECT state.restriction_scope, event.action, event.after_restriction_scope
           FROM ${schema}.catalog_course_public_visibility_states state
           JOIN ${schema}.catalog_course_public_visibility_events event ON event.id = state.current_event_id
           WHERE state.course_id = $1`,
          [first.id],
        ),
      ).resolves.toEqual([
        {
          restriction_scope: 'WHOLE_COURSE',
          action: 'RESTRICT_WHOLE_COURSE',
          after_restriction_scope: 'WHOLE_COURSE',
        },
      ]);
      const restricted = await readLearningPage(app, actor);
      expect(restricted.status).toBe(200);
      expect(restricted.body.data).toContainEqual(
        expect.objectContaining({
          enrollmentTarget: target,
          accessState: 'RESTRICTED',
          restrictionNotice: null,
        }),
      );
      const [, restrictedRunner] = ownedAttemptRunners(trace, actor.id);
      const restrictedStatements = statementsForAttempt(trace, restrictedRunner);
      await expect(
        source.query(
          `SELECT course.course_version, max(history.course_version) AS latest_version
           FROM ${schema}.catalog_courses course
           JOIN ${schema}.catalog_course_publication_history history ON history.course_id = course.id
           WHERE course.id = $1 GROUP BY course.course_version`,
          [first.id],
        ),
      ).resolves.toEqual([{ course_version: first.version + 1, latest_version: first.version }]);
      if ('hasCurrentSelection' in TypeOrmEffectiveMinorRevisionRepository.prototype) {
        const witness = restrictedStatements.find(
          (statement) =>
            isScalarCurrentSelection(statement) && statement.parameters[0] === first.id,
        );
        expect(witness?.parameters).toEqual([first.id, first.revisionId]);
        expect(witness?.result).toEqual([
          { selectedCourseId: first.id, selectedRevisionId: first.revisionId },
        ]);
      }
      const firstEnrollment = restrictedStatements.findIndex(
        ({ sql, parameters }) => ENROLLMENT_LOCK.test(sql) && parameters.includes(target),
      );
      const courseLocks = restrictedStatements.flatMap(({ sql, parameters }, index) =>
        COURSE_LOCK.test(sql) && parameters.includes(first.id) ? [index] : [],
      );
      expect(courseLocks).toHaveLength(2);
      expect(courseLocks[0]).toBeLessThan(firstEnrollment);
      expect(courseLocks[1]).toBeGreaterThan(firstEnrollment);
      expect(
        restrictedStatements.filter(({ sql }) =>
          /\bfrom\s+\S+\.catalog_course_public_visibility_events\b[\s\S]*\bfor share$/u.test(sql),
        ),
      ).toHaveLength(4);
      reportLearningStatementTrace(
        'restriction reader first and eventual recheck',
        statementsForAttempt(trace, runner),
        restrictedStatements,
      );
      reportWait('restriction', writer.pid, readerPid, 'catalog_courses', first.id);
    } finally {
      held.release();
      await Promise.allSettled([blocker.promise, listed, moderation]);
      trace.restore();
    }
  });

  it.each([
    { arm: 'compatibility', revocations: 1, requireBatch: false },
    { arm: 'compatibility', revocations: 2, requireBatch: false },
    { arm: 'batch contract', revocations: 1, requireBatch: true },
    { arm: 'batch contract', revocations: 2, requireBatch: true },
  ])(
    '$arm: retries legacy My Learning after $revocations production revocation(s)',
    async ({ revocations, requireBatch }) => {
      const { source, schema } = database;
      const actor = await authenticateLearningActor(app, source);
      const rows = await seedThreeCourses(database, actor);
      const [first, second, third] = rows;
      await setLearningPageOrder(source, schema, [third.target, second.target, first.target]);
      const removed = rows.slice(0, revocations);
      const { trace, holds } = holdEnrollmentWrites(
        app.get(DataSource),
        removed.map(({ capture }) => capture.acquisitionId),
      );
      const writers = removed.map(({ capture }) => revokeFixture(app, capture));
      for (const writer of writers) void writer.catch(() => undefined);

      let listed: Promise<Response> | undefined;
      try {
        const writerPids = await Promise.all(
          holds.map((hold, index) => {
            const writer = writers[index];
            if (writer === undefined) throw new Error('Expected corresponding revocation.');
            return hold.wait(writer);
          }),
        );
        listed = readLearningPage(app, actor);
        void listed.catch(() => undefined);
        for (const [index, row] of removed.entries()) {
          const writerPid = writerPids[index];
          const writer = writers[index];
          const hold = holds[index];
          if (writerPid === undefined || writer === undefined || hold === undefined)
            throw new Error('Expected reached revocation writer.');
          const readerPid = await expectDatabaseBlock(source, null, writerPid, /^select\b/u);
          const runner = ownedAttemptRunners(trace, actor.id)[index];
          const statements = statementsForAttempt(trace, runner);
          expectWaitingKey(statements, ENROLLMENT_LOCK, actor.id, row.target);
          hold.release();
          await expect(writer).resolves.toEqual({ enrollmentId: row.target, outcome: 'REVOKED' });
          reportWait(
            'revocation attempt ' + (index + 1),
            readerPid,
            writerPid,
            'learning_enrollments',
            row.target,
          );
        }

        const response = await listed;
        const attempts = ownedAttemptRunners(trace, actor.id);
        expect(attempts).toHaveLength(2);
        expect(attempts[0]).not.toBe(attempts[1]);
        const firstRead = statementsForAttempt(trace, attempts[0]);
        const secondRead = statementsForAttempt(trace, attempts[1]);
        expect(firstRead.at(-1)?.sql).toBe('rollback');
        expect(secondRead.at(-1)?.sql).toBe(revocations === 1 ? 'commit' : 'rollback');
        expect(firstRead.at(-1)?.completedAt).toBeLessThan(secondRead[0]?.completedAt ?? 0);
        if (requireBatch) {
          expectExactBatchPairs(firstRead, rows);
          expectExactBatchPairs(secondRead, [second, third]);
        }
        if (revocations === 1) {
          expect(response.status).toBe(200);
          expect(response.body.meta.totalItems).toBe(3);
          expect(response.body.data).toEqual([
            expect.objectContaining({
              enrollmentTarget: first.target,
              acquiredCourseRevisionId: first.capture.acquiredCourseRevisionId,
              accessState: 'REVOKED',
            }),
            expect.objectContaining({ enrollmentTarget: third.target, accessState: 'AVAILABLE' }),
            expect.objectContaining({ enrollmentTarget: second.target, accessState: 'AVAILABLE' }),
          ]);
        } else {
          expectSafeListFailure(response);
        }
        reportLearningStatementTrace('revocation whole-page reselect', firstRead, secondRead);
        for (const row of removed) {
          await expectEnrollmentBinding(database, row.capture, row.target, 'REVOKED');
        }
      } finally {
        for (const hold of holds) hold.release();
        await Promise.allSettled([...writers, listed]);
        trace.restore();
      }
    },
  );

  it.each([
    { view: 'ACTIVE', desired: 'ARCHIVED', expectedVersion: '0', version: '1' },
    { view: 'ARCHIVED', desired: 'ACTIVE', expectedVersion: '1', version: '2' },
  ] as const)(
    'retries My Learning $view after a committed organization write to $desired',
    async ({ view, desired, expectedVersion, version }) => {
      const { source, schema } = database;
      const actor = await authenticateLearningActor(app, source);
      const [first, second, third] = await seedThreeCourses(database, actor);
      const filter = 'limit=3&organizationState=' + view;
      const expectedRemaining = [third.target, second.target];
      await setLearningPageOrder(source, schema, [...expectedRemaining, first.target]);
      if (view === 'ARCHIVED') {
        for (const { target } of [first, second, third]) {
          const archived = await changeOrganization(app, actor, target, 'ARCHIVED', '0');
          expect(archived.status).toBe(200);
        }
      }

      const { trace, holds } = holdEnrollmentWrites(app.get(DataSource), [first.target]);
      const [hold] = holds;
      if (hold === undefined) throw new Error('Expected organization writer latch.');
      const writer = changeOrganization(app, actor, first.target, desired, expectedVersion);
      void writer.catch(() => undefined);
      let listed: Promise<Response> | undefined;
      try {
        const writerPid = await hold.wait(writer);
        listed = readLearningPage(app, actor, filter);
        void listed.catch(() => undefined);
        const readerPid = await expectDatabaseBlock(source, null, writerPid, /^select\b/u);
        const [firstRunner] = ownedAttemptRunners(trace, actor.id);
        expectWaitingKey(
          statementsForAttempt(trace, firstRunner),
          ENROLLMENT_LOCK,
          actor.id,
          first.target,
        );
        hold.release();
        const changed = await writer;
        expect(changed.status).toBe(200);
        expect(changed.body.data).toMatchObject({
          enrollmentTarget: first.target,
          organizationState: desired,
          organizationVersion: version,
        });
        const response = await listed;
        expect(response.status).toBe(200);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.body.meta.totalItems).toBe(2);
        expect(response.body.data).toEqual(
          expectedRemaining.map((enrollmentTarget) =>
            expect.objectContaining({
              enrollmentTarget,
              organizationState: view,
              accessState: 'AVAILABLE',
            }),
          ),
        );

        const attempts = ownedAttemptRunners(trace, actor.id);
        expect(attempts).toHaveLength(2);
        expect(attempts[0]).not.toBe(attempts[1]);
        for (const [index, runner] of attempts.entries()) {
          const statements = statementsForAttempt(trace, runner);
          expect(statements[0]?.sql).toBe('start transaction');
          expect(statements[1]?.sql).toBe('set transaction isolation level repeatable read');
          expect(statements.at(-1)?.sql).toBe(index === 0 ? 'rollback' : 'commit');
          expect(runner.isReleased).toBe(true);
          expect(
            statements
              .filter(({ errorCode }) => errorCode !== undefined)
              .map(({ sql, errorCode, parameters }) => ({
                target: parameters.includes(first.target),
                enrollment: ENROLLMENT_LOCK.test(sql),
                errorCode,
              })),
          ).toEqual(index === 0 ? [{ target: true, enrollment: true, errorCode: '40001' }] : []);
        }
        await expectEnrollmentBinding(database, first.capture, first.target, 'ACTIVE');
        await expect(
          source.query(
            `SELECT archived_at, organization_version::text FROM ${schema}.learning_enrollments
           WHERE enrollment_id = $1`,
            [first.target],
          ),
        ).resolves.toEqual([
          {
            archived_at: desired === 'ARCHIVED' ? expect.any(Date) : null,
            organization_version: version,
          },
        ]);
        reportWait(
          'organization ' + desired,
          readerPid,
          writerPid,
          'learning_enrollments',
          first.target,
        );
      } finally {
        hold.release();
        await Promise.allSettled([writer, listed]);
        trace.restore();
      }
    },
  );

  it('keeps the later Course lockable while overlapping readers wait on the first Course', async () => {
    const { source, schema } = database;
    const one = await authenticateLearningActor(app, source);
    const two = await authenticateLearningActor(app, source);
    const [first, later] = await orderedInitialCourses(source);
    const oneFirst = await grantLearningFixture(source, captureFor(one.id, first));
    const oneLater = await grantLearningFixture(source, captureFor(one.id, later));
    const twoFirst = await grantLearningFixture(source, captureFor(two.id, first));
    const twoLater = await grantLearningFixture(source, captureFor(two.id, later));
    await setLearningPageOrder(source, schema, [oneLater, oneFirst]);
    await setLearningPageOrder(source, schema, [twoFirst, twoLater]);

    const heldFirst = testLatch();
    const blocker = await startWriterTransaction(source, async (manager) => {
      await manager.query(`SELECT id FROM ${schema}.catalog_courses WHERE id = $1 FOR UPDATE`, [
        first.id,
      ]);
      await heldFirst.pause();
    });
    void blocker.promise.catch(() => undefined);

    const secondEntering = testLatch();
    let secondPid: number | undefined;
    const trace = traceLearningStatements(app.get(DataSource), {
      before: async ({ runner, sql }) => {
        if (!COURSE_LOCK.test(sql) || secondPid !== undefined) return;
        if (ownedAttemptRunners(trace, two.id)[0] !== runner) return;
        secondPid = await backendPid(runner);
        await secondEntering.pause();
      },
    });
    let listedOne: Promise<Response> | undefined;
    let listedTwo: Promise<Response> | undefined;
    try {
      await awaitTestLatch(heldFirst, blocker.promise);
      listedOne = readLearningPage(app, one);
      void listedOne.catch(() => undefined);
      const firstPid = await expectDatabaseBlock(source, null, blocker.pid, COURSE_LOCK);
      listedTwo = readLearningPage(app, two);
      void listedTwo.catch(() => undefined);
      await awaitTestLatch(secondEntering, listedTwo);
      if (secondPid === undefined) throw new Error('Expected second reader backend.');
      secondEntering.release();
      const secondBlocker = await expectOverlapWait(source, secondPid, [blocker.pid, firstPid]);

      for (const actor of [one, two]) {
        const [runner] = ownedAttemptRunners(trace, actor.id);
        const statements = statementsForAttempt(trace, runner);
        const courseLocks = statements.filter(({ sql }) => COURSE_LOCK.test(sql));
        expect(courseLocks).toHaveLength(1);
        expectWaitingKey(statements, COURSE_LOCK, first.id);
        expect(statements.filter(isBatchProof)).toHaveLength(0);
      }
      const unlockable = (): Promise<unknown> =>
        source.transaction((manager) =>
          manager.query(
            `SELECT id FROM ${schema}.catalog_courses WHERE id = $1 FOR UPDATE NOWAIT`,
            [first.id],
          ),
        );
      await expect(unlockable()).rejects.toMatchObject({ driverError: { code: '55P03' } });
      await expect(
        source.transaction((manager) =>
          manager.query(
            `SELECT id FROM ${schema}.catalog_courses WHERE id = $1 FOR UPDATE NOWAIT`,
            [later.id],
          ),
        ),
      ).resolves.toEqual([{ id: later.id }]);

      heldFirst.release();
      await blocker.promise;
      const [oneResult, twoResult] = await Promise.all([listedOne, listedTwo]);
      expect(oneResult.status).toBe(200);
      expect(twoResult.status).toBe(200);
      expect(oneResult.body.data).toEqual([
        expect.objectContaining({ enrollmentTarget: oneLater }),
        expect.objectContaining({ enrollmentTarget: oneFirst }),
      ]);
      expect(twoResult.body.data).toEqual([
        expect.objectContaining({ enrollmentTarget: twoFirst }),
        expect.objectContaining({ enrollmentTarget: twoLater }),
      ]);
      for (const actor of [one, two]) {
        const [runner] = ownedAttemptRunners(trace, actor.id);
        const statements = statementsForAttempt(trace, runner);
        expect(
          statements.filter(({ sql }) => COURSE_LOCK.test(sql)).map(({ parameters }) => parameters),
        ).toEqual([[first.id], [later.id]]);
        expect(statements.at(-1)?.sql).toBe('commit');
      }
      reportWait('overlap reader one', firstPid, blocker.pid, 'catalog_courses', first.id);
      reportWait('overlap reader two', secondPid, secondBlocker, 'catalog_courses', first.id);
    } finally {
      heldFirst.release();
      secondEntering.release();
      await Promise.allSettled([blocker.promise, listedOne, listedTwo]);
      trace.restore();
    }
  });

  it('keeps empty, revoked-only and single-active pages on the scalar path', async () => {
    const { source, schema } = database;
    const actor = await authenticateLearningActor(app, source);
    const [first, second, third] = await seedThreeCourses(database, actor);
    await revokeFixture(app, first.capture);
    await revokeFixture(app, second.capture);
    await setLearningPageOrder(source, schema, [first.target, second.target, third.target]);

    const trace = traceLearningStatements(app.get(DataSource));
    try {
      const revoked = await readLearningPage(app, actor, 'limit=2');
      const single = await readLearningPage(app, actor, 'limit=3');
      const empty = await readLearningPage(app, actor, 'page=3&limit=2');
      for (const response of [revoked, single, empty]) {
        expect(response.status).toBe(200);
        expect(response.body.meta.totalItems).toBe(3);
        expect(response.headers['cache-control']).toBe('no-store');
      }
      expect(revoked.body.data).toEqual([
        expect.objectContaining({ enrollmentTarget: first.target, accessState: 'REVOKED' }),
        expect.objectContaining({ enrollmentTarget: second.target, accessState: 'REVOKED' }),
      ]);
      expect(single.body.data).toHaveLength(3);
      expect(single.body.data[2]).toMatchObject({
        enrollmentTarget: third.target,
        accessState: 'AVAILABLE',
      });
      expect(empty.body.data).toEqual([]);
      const attempts = ownedAttemptRunners(trace, actor.id);
      expect(attempts).toHaveLength(3);
      for (const [index, runner] of attempts.entries()) {
        const statements = statementsForAttempt(trace, runner);
        expect(statements.filter(isBatchProof)).toHaveLength(0);
        expect(statements.filter(isScalarProof)).toHaveLength(index === 1 ? 1 : 0);
        expect(statements.filter(isScalarCurrentSelection)).toHaveLength(0);
        expect(statements.filter(isRecursiveCurrentSelection)).toHaveLength(index === 1 ? 1 : 0);
        expect(statements.filter(({ sql }) => COURSE_LOCK.test(sql))).toHaveLength(
          index === 1 ? 1 : 0,
        );
        expect(statements.at(-1)?.sql).toBe('commit');
      }
    } finally {
      trace.restore();
    }
  });

  it('batch contract: rolls back after the actual batch statement times out', async () => {
    const { source, schema } = database;
    const actor = await authenticateLearningActor(app, source);
    const [first, second] = await orderedInitialCourses(source);
    const firstCapture = captureFor(actor.id, first);
    const firstTarget = await grantLearningFixture(source, firstCapture);
    const secondCapture = captureFor(actor.id, second);
    const secondTarget = await grantLearningFixture(source, secondCapture);
    const table = 'catalog_course_revision_membership_seals';
    const held = testLatch();
    const blocker = await startWriterTransaction(source, async (manager) => {
      await manager.query(
        `LOCK TABLE ${schema}.catalog_course_revision_membership_seals IN ACCESS EXCLUSIVE MODE`,
      );
      await held.pause();
    });
    void blocker.promise.catch(() => undefined);
    const trace = traceLearningStatements(app.get(DataSource), {
      before: async (statement) => {
        if (isBatchProof(statement)) await statement.runner.query("SET LOCAL lock_timeout = '3s'");
      },
    });
    let listed: Promise<Response> | undefined;
    try {
      await awaitTestLatch(held, blocker.promise);
      listed = readLearningPage(app, actor);
      void listed.catch(() => undefined);
      const readerPid = await expectDatabaseBlock(
        source,
        null,
        blocker.pid,
        new RegExp(table, 'u'),
      );
      const response = await listed;
      expectSafeListFailure(response);
      const attempts = ownedAttemptRunners(trace, actor.id);
      expect(attempts).toHaveLength(1);
      const statements = statementsForAttempt(trace, attempts[0]);
      const batches = statements.filter(isBatchProof);
      expect(batches).toHaveLength(1);
      expect(batches[0]?.errorCode).toBe('55P03');
      expect(statements.filter(isScalarProof)).toHaveLength(0);
      expect(statements.at(-1)?.sql).toBe('rollback');
      expect(attempts[0]?.isReleased).toBe(true);
      held.release();
      await blocker.promise;
      await expectEnrollmentBinding(database, firstCapture, firstTarget, 'ACTIVE');
      await expectEnrollmentBinding(database, secondCapture, secondTarget, 'ACTIVE');
      process.stdout.write(
        JSON.stringify({
          schedule: 'batch lock timeout',
          readerPid,
          blockerPid: blocker.pid,
          relation: table,
          requestedMode: 'ACCESS SHARE',
          heldMode: 'ACCESS EXCLUSIVE',
          releaseOrder: ['reader rollback', 'blocker commit'],
          sqlState: '55P03',
          status: response.status,
        }) + '\n',
      );
    } finally {
      held.release();
      await Promise.allSettled([blocker.promise, listed]);
      trace.restore();
    }
  });
});

type OrderedPublishableCourses = readonly [
  AcceptedCatalogLaterFixture,
  AcceptedCatalogLaterFixture,
];

async function orderedPublishableCourses({
  source,
  schema,
}: LearningDatabase): Promise<OrderedPublishableCourses> {
  const first = await prepareAcceptedCatalogLater(source, schema.slice(1, -1), 1000);
  const second = await prepareAcceptedCatalogLater(source, schema.slice(1, -1), 1000);
  return first.courseId.localeCompare(second.courseId) < 0 ? [first, second] : [second, first];
}

function acquisitionOf(course: AcceptedCatalogLaterFixture, revisionId: string): FixtureCourse {
  return {
    id: course.courseId,
    ownerId: course.ownerId,
    version: 1,
    revisionId,
    rootId: course.publishedRevisionId,
    lessons: [],
  };
}

function readLearningPage(
  app: INestApplication,
  actor: LearningActor,
  query = 'limit=10',
): Promise<Response> {
  return Promise.resolve(
    withIdentity(request(app.getHttpServer()).get('/api/v1/learning?' + query), actor),
  );
}

function expectSafeListFailure(response: Response): void {
  expect(response.status).toBe(500);
  expect(response.type).toBe('application/problem+json');
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.body).toEqual({
    type: 'about:blank',
    title: 'Internal Server Error',
    status: 500,
    detail: 'An unexpected error occurred.',
    code: 'INTERNAL_ERROR',
    requestId: expect.any(String),
  });
  expect(response.headers['x-request-id']).toBe(response.body.requestId);
}

type OrderedInitialCourses = readonly [FixtureCourse, FixtureCourse];

async function orderedInitialCourses(source: DataSource): Promise<OrderedInitialCourses> {
  const first = await publishInitialFixture(source, [learningFixtureLesson()]);
  const second = await publishInitialFixture(source, [learningFixtureLesson()]);
  return first.id.localeCompare(second.id) < 0 ? [first, second] : [second, first];
}

function expectWaitingKey(
  statements: readonly LearningListStatement[],
  lock: RegExp,
  ...keyParts: string[]
): void {
  const waiting = statements.find(
    ({ sql, parameters }) => lock.test(sql) && keyParts.every((key) => parameters.includes(key)),
  );
  expect(waiting).toBeDefined();
  expect(waiting?.completedAt).toBeUndefined();
}

async function expectEnrollmentBinding(
  { source, schema }: LearningDatabase,
  capture: FixtureCapture,
  target: string,
  status: string,
): Promise<void> {
  await expect(
    source.query(
      `SELECT course_id, acquired_course_revision_id, status FROM ${schema}.learning_enrollments
       WHERE enrollment_id = $1 AND learner_id = $2`,
      [target, capture.learnerId],
    ),
  ).resolves.toEqual([
    {
      course_id: capture.courseId,
      acquired_course_revision_id: capture.acquiredCourseRevisionId,
      status,
    },
  ]);
}

function reportWait(
  schedule: string,
  waitingPid: number,
  blockingPid: number,
  relation: string,
  key: string,
): void {
  process.stdout.write(
    JSON.stringify({ schedule, waitingPid, blockingPid, relation, key, mode: 'FOR UPDATE' }) + '\n',
  );
}

interface SeededLearningRow {
  readonly capture: FixtureCapture;
  readonly target: string;
}

type ThreeLearningRows = readonly [SeededLearningRow, SeededLearningRow, SeededLearningRow];

async function seedThreeCourses(
  { source }: LearningDatabase,
  actor: LearningActor,
): Promise<ThreeLearningRows> {
  const courses = [
    ...(await orderedInitialCourses(source)),
    await publishInitialFixture(source, [learningFixtureLesson()]),
  ].sort((left, right) => left.id.localeCompare(right.id));
  const rows = await Promise.all(
    courses.map(async (course) => {
      const capture = captureFor(actor.id, course);
      return { capture, target: await grantLearningFixture(source, capture) };
    }),
  );
  const [first, second, third] = rows;
  if (first === undefined || second === undefined || third === undefined)
    throw new Error('Expected three independently acquired Courses.');
  return [first, second, third];
}

function revokeFixture(app: INestApplication, capture: FixtureCapture): Promise<unknown> {
  return app
    .get<RevokeAcquisitionAccessPort>(REVOKE_ACQUISITION_ACCESS_PORT)
    .revokeAcquisitionAccess({
      acquisitionId: capture.acquisitionId,
      revokedAt: '2026-12-12T00:01:00.456Z',
      sourceOrderId: capture.capturedOrderId,
      sourceEventId: randomUUID(),
    });
}

type OrganizationState = 'ACTIVE' | 'ARCHIVED';

function changeOrganization(
  app: INestApplication,
  actor: LearningActor,
  target: string,
  organizationState: OrganizationState,
  expectedOrganizationVersion: string,
): Promise<Response> {
  return Promise.resolve(
    withIdentity(
      request(app.getHttpServer()).put('/api/v1/learning/enrollments/' + target + '/organization'),
      actor,
    ).send({ organizationState, expectedOrganizationVersion }),
  );
}

function expectExactBatchPairs(
  statements: readonly LearningListStatement[],
  rows: readonly SeededLearningRow[],
): void {
  const proof = statements.filter(isBatchProof);
  expect(proof).toHaveLength(1);
  const batch = proof[0];
  const [courseIds, revisionIds] = batch?.parameters ?? [];
  if (!Array.isArray(courseIds) || !Array.isArray(revisionIds))
    throw new Error('Expected parameterized paired Course and acquired-revision keys.');
  expect(courseIds).toHaveLength(rows.length);
  expect(revisionIds).toHaveLength(rows.length);
  expect(courseIds.map((courseId, index) => [courseId, revisionIds[index]])).toEqual(
    expect.arrayContaining(
      rows.map(({ capture }) => [capture.courseId, capture.acquiredCourseRevisionId]),
    ),
  );
  expect(statements.filter(isScalarProof)).toHaveLength(0);
}

interface BlockingActivity {
  readonly blockers: readonly number[];
  readonly query: string;
}

async function expectOverlapWait(
  source: DataSource,
  readerPid: number,
  allowedBlockers: readonly number[],
): Promise<number> {
  const until = Date.now() + 5000;
  do {
    const rows: readonly BlockingActivity[] = await source.query(
      `SELECT query, pg_blocking_pids(pid) AS blockers FROM pg_stat_activity
       WHERE datname = current_database() AND pid = $1 AND wait_event_type = 'Lock'`,
      [readerPid],
    );
    const row = rows[0];
    const blocker = row?.blockers.find((pid) => allowedBlockers.includes(pid));
    if (
      row !== undefined &&
      blocker !== undefined &&
      COURSE_LOCK.test(row.query.replaceAll('"', '').toLowerCase())
    )
      return blocker;
    await delay(25);
  } while (Date.now() < until);
  throw new Error('Expected overlapping reader to wait on the first Course.');
}
