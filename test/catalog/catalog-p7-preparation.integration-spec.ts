import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { DataSource } from 'typeorm';

import { AppModule } from '../../src/app.module';
import { bootstrap, configureApplication } from '../../src/main';
import type {
  CatalogMediaBindingPreparationHint,
  CatalogMediaBindingPreparationIdentity,
} from '../../src/modules/catalog/application/contracts/catalog-media-binding-preparation.contracts';
import { CatalogAuthoringService } from '../../src/modules/catalog/application/services/catalog-authoring.service';
import { fingerprintCatalogMediaBindingPreparation } from '../../src/modules/catalog/application/services/catalog-media-binding-preparation-fingerprint';
import type { CoursePublication } from '../../src/modules/catalog/domain/catalog.types';
import { TypeOrmCatalogMediaBindingPreparationAdapter } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-media-binding-preparation.adapter';
import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';

import { CurrentCartDatabase } from '../commerce/commerce-current-cart.fixture';
import {
  addCourse,
  postTerminal,
  reserveCurrentCart,
  signIn,
} from '../commerce/commerce-terminal.fixture';
import {
  prepareAcceptedCatalogLater,
  publishCatalogLaterWithManager,
} from '../fixtures/catalog-publication-lock.fixture';
import { acquireDirectFree, observeDirectFreeRows } from '../learning/learning-direct-free.fixture';
import { authenticateLearningActor } from '../learning/learning.fixture';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  type IsolatedPostgresRun,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';
import {
  type BindingCourse,
  type BindingDatabase,
  insertBindingCourse,
  insertLaterPublication,
  insertMediaAssociation,
  newBindingLesson,
  promoteFile,
} from './catalog-media-binding.fixture';

interface SealCounts {
  readonly membership_count: number;
  readonly binding_count: number;
  readonly absence_count: number;
}

interface LessonIdentityRow {
  readonly stable_lesson_id: string;
}

interface ReceiptRow {
  readonly state: string;
  readonly attempts: number;
  readonly course_id: string;
  readonly publication_history_id: string;
  readonly abi_version: string | null;
  readonly facts_digest: string | null;
  readonly membership_count: number | null;
  readonly binding_count: number | null;
  readonly absence_count: number | null;
}

interface PaidCapture {
  readonly orderId: string;
}

interface BlockingRow {
  readonly pid: number;
  readonly query: string;
}

interface BoundFacts {
  readonly stable_lesson_id: string;
  readonly content_provenance_id: string;
  readonly content_ref: string;
  readonly lesson_content_version: string;
}

interface IdentifierRow {
  readonly id: string;
}

interface DeferredSignal {
  readonly ready: Promise<void>;
  release(): void;
}

interface PreparationCourseQueryBarrier {
  readonly reached: DeferredSignal;
  readonly lockTimeout: unknown;
  readonly databaseError: unknown;
  release(): void;
  restore(): void;
}

interface LockTimeoutRow {
  readonly lock_timeout: string;
}

type FixtureCapability = 'instructor' | 'content_moderator';
type FixtureMediaKind = 'TEXT' | 'VIDEO';

const ALL_NULL_SEAL: SealCounts = { membership_count: 2, binding_count: 0, absence_count: 2 };
const ONE_BOUND_SEAL: SealCounts = { membership_count: 1, binding_count: 1, absence_count: 0 };
const RECEIPTS = 'catalog_media_binding_preparation_receipts';

describe('Catalog standalone P7 preparation', () => {
  let run: IsolatedPostgresRun;
  let observer: DataSource;
  let app: INestApplication;
  let appClosed: boolean;
  let schema: string;
  let binding: BindingDatabase;
  const priorEnvironment = new Map<string, string | undefined>();

  beforeAll(async () => {
    run = await startIsolatedPostgres(
      createIsolatedPostgresPlan(
        createIsolatedPostgresEnvironment(randomBytes(32).toString('hex'), await loopbackPort()),
      ),
    );
    await run.migrate({ createDataSource: createIdentityDataSource });
    const options = createIsolatedPostgresDatabaseOptions(run.plan);
    observer = await createIdentityDataSource(options).initialize();
    schema = `"${run.plan.schemaName}"`;
    binding = { source: observer, schema, close: () => run.cleanup() };
    const environment = {
      NODE_ENV: 'test',
      PORT: String(await loopbackPort()),
      CORS_ALLOWED_ORIGINS: 'http://localhost:4200',
      COMMERCE_CURRENCY_CODE: 'USD',
      IDENTITY_THROTTLE_HMAC_SECRET: randomBytes(32).toString('base64url'),
      DATABASE_HOST: options.host,
      DATABASE_PORT: String(options.port),
      DATABASE_USERNAME: options.username,
      DATABASE_PASSWORD: options.password,
      DATABASE_NAME: options.database,
      DATABASE_SCHEMA: options.schema,
    };
    for (const [key, value] of Object.entries(environment)) {
      priorEnvironment.set(key, process.env[key]);
      process.env[key] = value;
    }
  });

  beforeEach(async () => {
    appClosed = false;
    app = await NestFactory.create(AppModule, { abortOnError: false, logger: false });
  });

  afterEach(async () => {
    try {
      if (!appClosed) await app?.close();
    } finally {
      jest.restoreAllMocks();
    }
  });

  afterAll(async () => {
    try {
      if (observer?.isInitialized) await observer.destroy();
    } finally {
      try {
        await run?.cleanup();
      } finally {
        for (const [key, old] of priorEnvironment) {
          if (old === undefined) delete process.env[key];
          else process.env[key] = old;
        }
      }
    }
  });

  it('durably seals historical nonempty all-null MINOR E without any acquisition', async () => {
    const authoring = app.get(CatalogAuthoringService);
    const owner = await insertActor(observer, schema, 'instructor');
    const moderator = await insertActor(observer, schema, 'content_moderator');
    const initial = await publishInitial(authoring, owner, moderator);
    const later = await publishMinor(authoring, observer, schema, initial, owner, moderator);
    const rolled = await authoring.rollbackMinor({
      actorId: moderator,
      courseId: initial.courseId,
      revisionId: later.publishedRevisionId,
      expectedCourseVersion: later.courseVersion,
      reason: null,
    });
    expect(rolled).toMatchObject({
      kind: 'rolled_back',
      publication: { publishedRevisionId: initial.publishedRevisionId },
    });
    if (rolled.kind !== 'rolled_back') throw new Error('Expected a real rollback transition.');

    const revisionId = later.publishedRevisionId;
    await expect(
      observer.query(
        `SELECT r.kind, r.lifecycle, h.transition_kind, c.current_published_revision_id
         FROM ${schema}.catalog_course_publication_history h
         JOIN ${schema}.catalog_course_revisions r ON r.id = h.published_revision_id
         JOIN ${schema}.catalog_courses c ON c.id = h.course_id
         WHERE r.id = $1`,
        [revisionId],
      ),
    ).resolves.toEqual([
      {
        kind: 'MINOR',
        lifecycle: 'ACCEPTED',
        transition_kind: 'LATER_PUBLICATION',
        current_published_revision_id: initial.publishedRevisionId,
      },
    ]);
    await expect(
      observer.query(
        `SELECT content_provenance_id, media_source_kind
         FROM ${schema}.catalog_course_revision_lessons
         WHERE course_revision_id = $1 ORDER BY stable_lesson_id`,
        [revisionId],
      ),
    ).resolves.toEqual(Array(2).fill({ content_provenance_id: null, media_source_kind: null }));
    await assertNoAcquisition(observer, schema);
    await expect(readSeal(observer, schema, revisionId)).resolves.toEqual([]);

    const sibling = await publishMinor(
      authoring,
      observer,
      schema,
      rolled.publication,
      owner,
      moderator,
    );
    const control = await publishInitial(authoring, owner, moderator);
    await expect(
      observer.query(
        `INSERT INTO ${schema}.${RECEIPTS} (catalog_snapshot_id, course_id, publication_history_id)
         SELECT published_revision_id, $1, id FROM ${schema}.catalog_course_publication_history
         WHERE published_revision_id = $2 AND transition_kind = 'LATER_PUBLICATION'`,
        [control.courseId, revisionId],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    await startRealWorkers(app);
    await expect(app.getUrl()).resolves.toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const seal = await waitForSeal(observer, schema, revisionId);
    await assertNoAcquisition(observer, schema);
    await expect(readSeal(observer, schema, initial.publishedRevisionId)).resolves.toEqual([]);
    expect(seal).toEqual([ALL_NULL_SEAL]);
    await expect(readReceipt(observer, schema, revisionId)).resolves.toMatchObject({
      state: 'COMPLETE',
      course_id: initial.courseId,
      ...ALL_NULL_SEAL,
    });
    const historyRows: IdentifierRow[] = await observer.query(
      `SELECT id FROM ${schema}.catalog_course_publication_history
       WHERE published_revision_id = $1 AND transition_kind = 'LATER_PUBLICATION'`,
      [revisionId],
    );
    expect(historyRows).toHaveLength(1);
    await expect(readReceipt(observer, schema, revisionId)).resolves.toMatchObject({
      publication_history_id: historyRows[0]?.id,
    });
    await expect(
      readReceipt(observer, schema, initial.publishedRevisionId),
    ).resolves.toBeUndefined();
    const other = await waitForReceipt(observer, schema, sibling.publishedRevisionId, 'COMPLETE');
    expect(other).toMatchObject({ course_id: initial.courseId, ...ALL_NULL_SEAL });
    expect(other?.publication_history_id).not.toBe(historyRows[0]?.id);
    await expect(
      readReceipt(observer, schema, control.publishedRevisionId),
    ).resolves.toBeUndefined();
  });

  it('rolls back version-zero bindings and seal when completion fails in PostgreSQL, then recovers', async () => {
    const target = await seedLaterBinding(binding, 'TEXT');
    const revision = target.catalogSnapshotId;
    const sequence = `${schema}.p7_completion_fault_was_reached`;
    await observer.query(`
      CREATE SEQUENCE ${sequence};
      CREATE FUNCTION ${schema}.p7_fail_complete() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.catalog_snapshot_id = '${revision}' AND NEW.state = 'COMPLETE' THEN
          IF EXISTS (SELECT 1 FROM ${schema}.catalog_media_binding_seals
                      WHERE catalog_snapshot_id = NEW.catalog_snapshot_id)
             AND EXISTS (SELECT 1 FROM ${schema}.catalog_media_bindings
                          WHERE catalog_snapshot_id = NEW.catalog_snapshot_id) THEN
            PERFORM nextval('${sequence}'::regclass);
          END IF;
          RAISE EXCEPTION 'P7 completion fault' USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER p7_test_fail_complete BEFORE UPDATE ON ${schema}.${RECEIPTS}
        FOR EACH ROW EXECUTE FUNCTION ${schema}.p7_fail_complete()
    `);
    try {
      await startRealWorkers(app);
      const retry = await waitForReceipt(observer, schema, revision, 'RETRY_UNAVAILABLE');
      expect(retry).toMatchObject({
        state: 'RETRY_UNAVAILABLE',
        attempts: 1,
        membership_count: null,
        binding_count: null,
        absence_count: null,
      });
      await expect(observer.query(`SELECT is_called FROM ${sequence}`)).resolves.toEqual([
        { is_called: true },
      ]);
      const retrySchedule = await observer.query(
        `SELECT next_attempt_at > clock_timestamp() AS deferred
         FROM ${schema}.${RECEIPTS} WHERE catalog_snapshot_id = $1`,
        [revision],
      );
      expect(retrySchedule).toEqual([{ deferred: true }]);
      await expect(readSeal(observer, schema, revision)).resolves.toEqual([]);
      await expect(readBindings(observer, schema, revision)).resolves.toEqual([]);
    } finally {
      await observer.query(`
        DROP TRIGGER p7_test_fail_complete ON ${schema}.${RECEIPTS};
        DROP FUNCTION ${schema}.p7_fail_complete();
        DROP SEQUENCE ${sequence}
      `);
    }
    expect(await waitForReceipt(observer, schema, revision, 'COMPLETE')).toMatchObject(
      ONE_BOUND_SEAL,
    );
    await expect(readSeal(observer, schema, revision)).resolves.toEqual([ONE_BOUND_SEAL]);
    await expect(readBindings(observer, schema, revision)).resolves.toEqual([
      {
        stable_lesson_id: target.lesson.stableLessonId,
        content_provenance_id: target.lesson.contentProvenanceId,
        content_ref: target.lesson.contentRef,
        lesson_content_version: '0',
      },
    ]);
    await assertOneBindingDigest(observer, schema, target);
  });

  it('distinguishes durable Media non-readiness from a count-compatible conflicting seal', async () => {
    const waiting = await seedLaterBinding(binding, 'VIDEO');
    const foreign = await seedLaterBinding(binding, 'TEXT');
    const unavailable = foreign.catalogSnapshotId;
    const conflictingRef = 'different immutable reference';
    await observer.transaction(async (manager) => {
      await manager.query(
        `INSERT INTO ${schema}.catalog_media_bindings
           (catalog_snapshot_id, stable_lesson_id, content_provenance_id,
            content_ref, lesson_content_version, content_kind)
         VALUES ($1, $2, $3, $4, 0, 'TEXT')`,
        [
          unavailable,
          foreign.lesson.stableLessonId,
          foreign.lesson.contentProvenanceId,
          conflictingRef,
        ],
      );
      await manager.query(
        `INSERT INTO ${schema}.catalog_media_binding_seals
           (catalog_snapshot_id, membership_count, binding_count, absence_count)
         VALUES ($1, 1, 1, 0)`,
        [unavailable],
      );
    });
    const existing = await readBindings(observer, schema, unavailable);
    expect(existing).toMatchObject([{ content_ref: conflictingRef }]);

    await startRealWorkers(app);
    expect(
      await waitForReceipt(observer, schema, waiting.catalogSnapshotId, 'RETRY_NOT_READY'),
    ).toMatchObject({ membership_count: null, binding_count: null, absence_count: null });
    expect(
      await waitForReceipt(observer, schema, unavailable, 'INTEGRITY_UNAVAILABLE'),
    ).toMatchObject({
      membership_count: null,
      binding_count: null,
      absence_count: null,
    });
    await expect(readSeal(observer, schema, waiting.catalogSnapshotId)).resolves.toEqual([]);
    await expect(readBindings(observer, schema, waiting.catalogSnapshotId)).resolves.toEqual([]);
    await expect(readBindings(observer, schema, unavailable)).resolves.toEqual(existing);
    await expect(readSeal(observer, schema, unavailable)).resolves.toEqual([ONE_BOUND_SEAL]);

    await promoteFile(binding, waiting.lesson);
    expect(
      await waitForReceipt(observer, schema, waiting.catalogSnapshotId, 'COMPLETE'),
    ).toMatchObject(ONE_BOUND_SEAL);
    await expect(readBindings(observer, schema, unavailable)).resolves.toEqual(existing);
  });

  it('keeps paid capture and direct-free acquisition available before and after preparation', async () => {
    const authoring = app.get(CatalogAuthoringService);
    const owner = await insertActor(observer, schema, 'instructor');
    const moderator = await insertActor(observer, schema, 'content_moderator');
    const paidSource = await publishInitial(authoring, owner, moderator, 25);
    const paid = await publishMinor(authoring, observer, schema, paidSource, owner, moderator, 25);
    const freeSource = await publishInitial(authoring, owner, moderator);
    const free = await publishMinor(authoring, observer, schema, freeSource, owner, moderator);
    const paidId = paid.publishedRevisionId;
    const freeId = free.publishedRevisionId;
    await expect(readReceipt(observer, schema, paidId)).resolves.toBeUndefined();
    await expect(readReceipt(observer, schema, freeId)).resolves.toBeUndefined();

    configureApplication(app);
    await app.listen(0, '127.0.0.1');
    const first = await purchase(app, observer, run.plan.schemaName, paid.courseId);
    const freeLearner = await authenticateLearningActor(app, observer);
    await acquireDirectFree(app, freeLearner, free.courseId).expect(201);
    await expect(readReceipt(observer, schema, paidId)).resolves.toBeUndefined();
    await expect(readReceipt(observer, schema, freeId)).resolves.toBeUndefined();
    await expect(readSeal(observer, schema, paidId)).resolves.toEqual([ALL_NULL_SEAL]);
    await expect(readSeal(observer, schema, freeId)).resolves.toEqual([ALL_NULL_SEAL]);

    const adapter = new TypeOrmCatalogMediaBindingPreparationAdapter(observer);
    await prepareOne(adapter, paidId);
    await prepareOne(adapter, freeId);
    const paidReceipt = await readReceipt(observer, schema, paidId);
    const freeReceipt = await readReceipt(observer, schema, freeId);
    expect(paidReceipt).toMatchObject({
      state: 'COMPLETE',
      course_id: paid.courseId,
      ...ALL_NULL_SEAL,
    });
    expect(freeReceipt).toMatchObject({
      state: 'COMPLETE',
      course_id: free.courseId,
      ...ALL_NULL_SEAL,
    });
    expect(freeReceipt?.publication_history_id).not.toBe(paidReceipt?.publication_history_id);

    const second = await purchase(app, observer, run.plan.schemaName, paid.courseId);
    const otherFreeLearner = await authenticateLearningActor(app, observer);
    await acquireDirectFree(app, otherFreeLearner, free.courseId).expect(201);
    const paidRows = await observer.query(
      `SELECT o.id, o.status, e.acquired_course_revision_id
       FROM ${schema}.commerce_orders o
       JOIN ${schema}.learning_enrollments e ON e.captured_order_id = o.id
       WHERE o.id = ANY($1::uuid[]) AND e.status = 'ACTIVE' ORDER BY o.id`,
      [[first.orderId, second.orderId]],
    );
    expect(paidRows).toEqual(
      [first.orderId, second.orderId].sort().map((id) => ({
        id,
        status: 'CAPTURED',
        acquired_course_revision_id: paidId,
      })),
    );
    for (const learner of [freeLearner, otherFreeLearner]) {
      const evidence = await observeDirectFreeRows(
        { source: observer, schema, close: () => run.cleanup() },
        learner.id,
      );
      expect(evidence).toMatchObject([
        [{ acquired_course_revision_id: freeId, status: 'ACTIVE' }],
        [{ acquired_course_revision_id: freeId, outcome: 'CREATED' }],
      ]);
    }
    await expect(readReceipt(observer, schema, paidId)).resolves.toEqual(paidReceipt);
    await expect(readReceipt(observer, schema, freeId)).resolves.toEqual(freeReceipt);
    await expect(
      observer.query(`DELETE FROM ${schema}.${RECEIPTS} WHERE catalog_snapshot_id = $1`, [paidId]),
    ).rejects.toBeDefined();
    await expect(
      observer.query(
        `UPDATE ${schema}.${RECEIPTS} SET facts_digest = repeat('a', 64)
         WHERE catalog_snapshot_id = $1`,
        [paidId],
      ),
    ).rejects.toBeDefined();
    await expect(readReceipt(observer, schema, paidId)).resolves.toEqual(paidReceipt);
  });

  it('preserves Course-first contention, concurrent acquisition and stale failure CAS', async () => {
    const service = app.get(CatalogAuthoringService);
    const owner = await insertActor(observer, schema, 'instructor');
    const moderator = await insertActor(observer, schema, 'content_moderator');
    const initial = await publishInitial(service, owner, moderator);
    const later = await publishMinor(service, observer, schema, initial, owner, moderator);
    const revision = later.publishedRevisionId;
    configureApplication(app);
    await app.listen(0, '127.0.0.1');
    const learner = await authenticateLearningActor(app, observer);
    const adapter = new TypeOrmCatalogMediaBindingPreparationAdapter(observer);
    const candidate = (await adapter.findUnreceipted()).find(
      ({ catalogSnapshotId }) => catalogSnapshotId === revision,
    );
    if (candidate === undefined) throw new Error('Expected committed eligible history.');

    const holder = observer.createQueryRunner();
    await holder.connect();
    await holder.startTransaction();
    const acquire = acquireDirectFree(app, learner, later.courseId).expect(201);
    const result = await (async () => {
      try {
        const pidRows: { readonly pid: number }[] = await holder.query(
          'SELECT pg_backend_pid() AS pid',
        );
        const holderPid = pidRows[0]?.pid;
        if (holderPid === undefined) throw new Error('Expected separate PostgreSQL connection.');
        await holder.query(`SELECT id FROM ${schema}.catalog_courses WHERE id = $1 FOR UPDATE`, [
          later.courseId,
        ]);
        await adapter.materialize(candidate);
        const hint = (await adapter.findDue(null)).find(
          ({ catalogSnapshotId }) => catalogSnapshotId === revision,
        );
        if (hint === undefined)
          throw new Error('Expected materialization under a held Course lock.');
        const publicRequest = Promise.resolve(acquire).then(
          () => ({ ok: true }),
          (error: unknown) => ({ ok: false, error }),
        );
        try {
          await expect(waitForBlockedCourse(observer, holderPid)).resolves.toHaveLength(1);
          const courseQuery = pausePreparationCourseQuery(observer, later.courseId);
          const transaction = adapter.attempt(hint);
          try {
            await waitForSignal(courseQuery.reached);
            // A receipt-first contender already owns the row at this pre-query barrier.
            await observer.transaction(async (manager) => {
              await expect(
                manager.query(
                  `SELECT state FROM ${schema}.${RECEIPTS}
                   WHERE catalog_snapshot_id = $1 FOR UPDATE NOWAIT`,
                  [revision],
                ),
              ).resolves.toEqual([{ state: 'PENDING' }]);
            });

            courseQuery.release();
            const failure = await transaction;
            expect(courseQuery.lockTimeout).toBe('250ms');
            expect(courseQuery.databaseError).toMatchObject({ driverError: { code: '55P03' } });
            expect(failure).toMatchObject({ kind: 'FAILED', outcome: 'UNAVAILABLE' });
            expect(await readReceipt(observer, schema, revision)).toMatchObject({
              state: 'PENDING',
              attempts: 0,
            });
            return { failure, hint };
          } finally {
            courseQuery.release();
            try {
              await transaction;
            } finally {
              courseQuery.restore();
            }
          }
        } finally {
          await holder.rollbackTransaction();
          const response = await publicRequest;
          if ('error' in response) throw response.error;
        }
      } finally {
        if (holder.isTransactionActive) await holder.rollbackTransaction();
        await holder.release();
      }
    })();

    // Model the failed process disappearing before bookkeeping, then two new attempts.
    const restart = new TypeOrmCatalogMediaBindingPreparationAdapter(observer);
    const outcomes = await Promise.all([
      adapter.attempt(result.hint),
      restart.attempt(result.hint),
    ]);
    expect(outcomes.map(({ kind }) => kind).sort()).toEqual(['COMPLETE', 'SKIPPED']);
    const complete = await readReceipt(observer, schema, revision);
    expect(complete).toMatchObject({ state: 'COMPLETE', attempts: 1, ...ALL_NULL_SEAL });
    if (result.failure.kind !== 'FAILED')
      throw new Error('Expected a previously observed failure.');
    await adapter.recordFailure(result.failure);
    await expect(readReceipt(observer, schema, revision)).resolves.toEqual(complete);
    await expect(restart.attempt(result.hint)).resolves.toEqual({ kind: 'SKIPPED' });
    const actual = await observeDirectFreeRows(binding, learner.id);
    expect(actual).toMatchObject([
      [{ acquired_course_revision_id: revision, status: 'ACTIVE' }],
      [{ acquired_course_revision_id: revision, outcome: 'CREATED' }],
    ]);
  });

  it('recovers an aborted materialization and preserves a commit with lost acknowledgement', async () => {
    const initial = await insertBindingCourse(binding, [newBindingLesson(null)]);
    const target = await insertLaterPublication(binding, initial);
    const revision = target.catalogSnapshotId;
    const adapter = new TypeOrmCatalogMediaBindingPreparationAdapter(observer);
    const candidate = (await adapter.findUnreceipted()).find(
      ({ catalogSnapshotId }) => catalogSnapshotId === revision,
    );
    if (candidate === undefined) throw new Error('Expected committed eligible history.');
    await observer.query(`
      CREATE FUNCTION ${schema}.p7_fail_materialization() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.catalog_snapshot_id = '${revision}' THEN
          RAISE EXCEPTION 'P7 materialization fault' USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER p7_test_fail_materialization BEFORE INSERT ON ${schema}.${RECEIPTS}
        FOR EACH ROW EXECUTE FUNCTION ${schema}.p7_fail_materialization()
    `);
    try {
      await expect(adapter.materialize(candidate)).rejects.toMatchObject({ code: 'P0001' });
      await expect(readReceipt(observer, schema, revision)).resolves.toBeUndefined();
      await expect(readSeal(observer, schema, revision)).resolves.toEqual([]);
      await expect(adapter.findUnreceipted()).resolves.toContainEqual(candidate);
    } finally {
      await observer.query(`
        DROP TRIGGER p7_test_fail_materialization ON ${schema}.${RECEIPTS};
        DROP FUNCTION ${schema}.p7_fail_materialization()
      `);
    }
    await adapter.materialize(candidate);
    const hint = (await adapter.findDue(null)).find(
      ({ catalogSnapshotId }) => catalogSnapshotId === revision,
    );
    if (hint === undefined) throw new Error('Expected an independently committed pending receipt.');

    let committed = false;
    const createRunner = observer.createQueryRunner.bind(observer);
    const runnerFactory = jest
      .spyOn(observer, 'createQueryRunner')
      .mockImplementationOnce((mode) => {
        const runner = createRunner(mode);
        const commit = runner.commitTransaction.bind(runner);
        jest.spyOn(runner, 'commitTransaction').mockImplementationOnce(async () => {
          await commit();
          committed = true;
          throw new Error('Synthetic lost commit acknowledgement');
        });
        return runner;
      });
    const result = await adapter.attempt(hint);
    runnerFactory.mockRestore();
    expect(committed).toBe(true);
    expect(result).toMatchObject({ kind: 'FAILED', outcome: 'UNAVAILABLE' });
    const durable = await readReceipt(observer, schema, revision);
    expect(durable).toMatchObject({
      state: 'COMPLETE',
      attempts: 1,
      membership_count: 1,
      binding_count: 0,
      absence_count: 1,
    });
    await expect(readSeal(observer, schema, revision)).resolves.toEqual([
      { membership_count: 1, binding_count: 0, absence_count: 1 },
    ]);
    if (result.kind !== 'FAILED') throw new Error('Expected ambiguous-outcome retry bookkeeping.');
    await adapter.recordFailure(result);
    await expect(adapter.attempt(hint)).resolves.toEqual({ kind: 'SKIPPED' });
    await expect(readReceipt(observer, schema, revision)).resolves.toEqual(durable);
  });

  it('bounds committed discovery and wraps due hints around a late lower key despite failed bookkeeping', async () => {
    const adapter = new TypeOrmCatalogMediaBindingPreparationAdapter(observer);
    const ordinary = await Promise.all(
      Array.from({ length: 21 }, async () =>
        insertLaterPublication(
          binding,
          await insertBindingCourse(binding, [newBindingLesson(null)]),
        ),
      ),
    );
    const poison = await seedLaterBinding(binding, 'VIDEO');
    const late = await prepareAcceptedCatalogLater(observer, run.plan.schemaName, 0);
    const writer = observer.createQueryRunner();
    await writer.connect();
    await writer.startTransaction();
    try {
      await publishCatalogLaterWithManager(writer.manager, late);
      for (const size of [10, 10, 2]) {
        const discovered = await adapter.findUnreceipted();
        expect(discovered).toHaveLength(size);
        expect(discovered.map(({ catalogSnapshotId }) => catalogSnapshotId)).not.toContain(
          late.revisionId,
        );
        for (const identity of discovered) await adapter.materialize(identity);
      }
      await expect(adapter.findUnreceipted()).resolves.toEqual([]);
      await observer.query(
        `UPDATE ${schema}.${RECEIPTS} receipt
         SET next_attempt_at = '2000-01-03 00:00:00+00'::timestamptz + items.position * interval '1 microsecond'
         FROM unnest($1::uuid[]) WITH ORDINALITY AS items(id, position)
         WHERE receipt.catalog_snapshot_id = items.id`,
        [ordinary.map(({ catalogSnapshotId }) => catalogSnapshotId)],
      );
      await observer.query(
        `UPDATE ${schema}.${RECEIPTS} SET next_attempt_at = '2000-01-01 00:00:00+00'
         WHERE catalog_snapshot_id = $1`,
        [poison.catalogSnapshotId],
      );
      const page = await adapter.findDue(null);
      expect(page).toHaveLength(20);
      expect(page[0]?.catalogSnapshotId).toBe(poison.catalogSnapshotId);
      const end = page.at(-1);
      if (end === undefined) throw new Error('Expected a due continuation.');

      await writer.commitTransaction();
      const newlyCommitted = await adapter.findUnreceipted();
      expect(newlyCommitted).toHaveLength(1);
      const identity = newlyCommitted[0];
      if (identity?.catalogSnapshotId !== late.revisionId)
        throw new Error('Expected late history.');
      await adapter.materialize(identity);
      await observer.query(
        `UPDATE ${schema}.${RECEIPTS} SET next_attempt_at = '2000-01-02 00:00:00+00'
         WHERE catalog_snapshot_id = $1`,
        [late.revisionId],
      );
      const tail = await adapter.findDue(end);
      expect(tail).toHaveLength(2);
      expect(tail.map(({ catalogSnapshotId }) => catalogSnapshotId)).not.toContain(late.revisionId);
      expect(
        (await adapter.findDue(null)).map(({ catalogSnapshotId }) => catalogSnapshotId),
      ).toContain(late.revisionId);
    } finally {
      if (writer.isTransactionActive) await writer.rollbackTransaction();
      await writer.release();
    }

    await observer.query(`
      CREATE SEQUENCE ${schema}.p7_bookkeeping_fault_reached;
      CREATE FUNCTION ${schema}.p7_fail_bookkeeping() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.catalog_snapshot_id = '${poison.catalogSnapshotId}' AND NEW.state = 'RETRY_NOT_READY' THEN
          PERFORM nextval('${schema}.p7_bookkeeping_fault_reached'::regclass);
          RAISE EXCEPTION 'P7 retry bookkeeping fault' USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER p7_test_fail_bookkeeping BEFORE UPDATE ON ${schema}.${RECEIPTS}
        FOR EACH ROW EXECUTE FUNCTION ${schema}.p7_fail_bookkeeping()
    `);
    try {
      await startRealWorkers(app);
      const targets = [
        late.revisionId,
        ...ordinary.map(({ catalogSnapshotId }) => catalogSnapshotId),
      ];
      await Promise.all(targets.map((id) => waitForReceipt(observer, schema, id, 'COMPLETE')));
      await expect(
        observer.query(`SELECT is_called FROM ${schema}.p7_bookkeeping_fault_reached`),
      ).resolves.toEqual([{ is_called: true }]);
      expect(await readReceipt(observer, schema, poison.catalogSnapshotId)).toMatchObject({
        attempts: 0,
        state: 'PENDING',
      });
      await expect(readSeal(observer, schema, poison.catalogSnapshotId)).resolves.toEqual([]);
    } finally {
      await observer.query(`
        DROP TRIGGER p7_test_fail_bookkeeping ON ${schema}.${RECEIPTS};
        DROP FUNCTION ${schema}.p7_fail_bookkeeping();
        DROP SEQUENCE ${schema}.p7_bookkeeping_fault_reached
      `);
    }
    await promoteFile(binding, poison.lesson);
    await waitForReceipt(observer, schema, poison.catalogSnapshotId, 'COMPLETE');
  });

  it('preserves distinct null, empty-string and version-zero tags in stable UUID order', () => {
    const catalogSnapshotId = '314f82b6-dc91-4ab7-928e-c527c296b473';
    const earlier = '0190abcd-1792-4cea-88c0-45e5d1ad3fb0';
    const later = '98add64f-ac71-456b-bc92-23ff1a807b2f';
    const result = fingerprintCatalogMediaBindingPreparation({
      catalogSnapshotId,
      members: [
        { stableLessonId: later, contentProvenanceId: '', mediaSourceKind: null },
        { stableLessonId: earlier, contentProvenanceId: null, mediaSourceKind: null },
      ],
      bindings: [
        {
          catalogSnapshotId,
          stableLessonId: later,
          contentProvenanceId: '',
          contentRef: 'é;',
          contentKind: 'TEXT',
          lessonContentVersion: 0,
        },
      ],
    });
    expect(result.frame.toString('utf8')).toBe(
      'CMB-P7-PREP/v1\n' +
        'U36:0190abcd-1792-4cea-88c0-45e5d1ad3fb0NNA\n' +
        'U36:98add64f-ac71-456b-bc92-23ff1a807b2fS0:NRS3:é;S4:TEXTV0;\n',
    );
    expect(result).toMatchObject({ membershipCount: 2, bindingCount: 1, absenceCount: 1 });
  });

  it('keeps one local sweep in flight and waits for its real attempt during application shutdown', async () => {
    const revision = await insertLaterPublication(
      binding,
      await insertBindingCourse(binding, [newBindingLesson(null)]),
    );
    const adapter = TypeOrmCatalogMediaBindingPreparationAdapter.prototype;
    const attempt = adapter.attempt;
    const entered = deferredSignal();
    const resume = deferredSignal();
    const sweep = jest.spyOn(adapter, 'findDue');
    const work = jest.spyOn(adapter, 'attempt').mockImplementation(async function (
      this: TypeOrmCatalogMediaBindingPreparationAdapter,
      hint,
    ) {
      const result = await attempt.call(this, hint);
      if (hint.catalogSnapshotId === revision.catalogSnapshotId) {
        entered.release();
        await resume.ready;
      }
      return result;
    });
    let closing: Promise<void> | undefined;
    try {
      expect(sweep).not.toHaveBeenCalled();
      await startRealWorkers(app);
      await waitForSignal(entered);
      expect(await readReceipt(observer, schema, revision.catalogSnapshotId)).toMatchObject({
        state: 'COMPLETE',
      });
      const sweepCount = sweep.mock.calls.length;
      expect(sweepCount).toBeGreaterThan(0);
      await delay(1_100);
      expect(sweep).toHaveBeenCalledTimes(sweepCount);
      expect(work).toHaveBeenCalledTimes(1);

      let stopped = false;
      closing = app.close().then(() => {
        stopped = true;
        appClosed = true;
      });
      await delay(50);
      expect(stopped).toBe(false);
      resume.release();
      await closing;
      await delay(1_100);
      expect(stopped).toBe(true);
      expect(sweep).toHaveBeenCalledTimes(sweepCount);
    } finally {
      resume.release();
      await closing;
      work.mockRestore();
      sweep.mockRestore();
    }
  });

  it('R1 fairness discovery reaches a later E despite ten permanent INSERT failures and wraps to a late lower key', async () => {
    const late = await prepareAcceptedCatalogLater(observer, run.plan.schemaName, 0);
    const writer = observer.createQueryRunner();
    await writer.connect();
    await writer.startTransaction();
    const firstSweep = deferredSignal();
    const allowFirstDue = deferredSignal();
    const checkedSweep = deferredSignal();
    const allowShutdown = deferredSignal();
    const testRevisions: string[] = [];
    let faultInstalled = false;
    try {
      await publishCatalogLaterWithManager(writer.manager, late);
      testRevisions.push(late.revisionId);
      const poisoned: string[] = [];
      for (let i = 0; i < 10; i++) {
        const target = await insertLaterPublication(
          binding,
          await insertBindingCourse(binding, [newBindingLesson(null)]),
        );
        poisoned.push(target.catalogSnapshotId);
        testRevisions.push(target.catalogSnapshotId);
      }
      const healthy = await insertLaterPublication(
        binding,
        await insertBindingCourse(binding, [newBindingLesson(null)]),
      );
      const healthyId = healthy.catalogSnapshotId;
      testRevisions.push(healthyId);
      const chronological: IdentifierRow[] = await writer.query(
        `SELECT published_revision_id AS id FROM ${schema}.catalog_course_publication_history
         WHERE published_revision_id = ANY($1::uuid[]) AND transition_kind = 'LATER_PUBLICATION'
         ORDER BY published_at, id`,
        [testRevisions],
      );
      expect(chronological.map(({ id }) => id)).toEqual(testRevisions);
      const databaseAdapter = new TypeOrmCatalogMediaBindingPreparationAdapter(observer);
      expect(
        (await databaseAdapter.findUnreceipted()).map(({ catalogSnapshotId }) => catalogSnapshotId),
      ).toEqual(poisoned);
      const sequence = `${schema}.p7_discovery_insert_failures`;
      await observer.query(`
        CREATE SEQUENCE ${sequence};
        CREATE FUNCTION ${schema}.p7_block_leading_receipts() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.catalog_snapshot_id IN (${poisoned.map((id) => `'${id}'`).join(', ')}) THEN
            PERFORM nextval('${sequence}'::regclass);
            RAISE EXCEPTION 'P7 leading receipt fault' USING ERRCODE = 'P0001';
          END IF;
          RETURN NEW;
        END;
        $$;
        CREATE TRIGGER p7_test_block_leading_receipts BEFORE INSERT ON ${schema}.${RECEIPTS}
          FOR EACH ROW EXECUTE FUNCTION ${schema}.p7_block_leading_receipts()
      `);
      faultInstalled = true;

      const prototype = TypeOrmCatalogMediaBindingPreparationAdapter.prototype;
      const selectDue = prototype.findDue;
      let sweeps = 0;
      jest.spyOn(prototype, 'findDue').mockImplementation(async function (
        this: TypeOrmCatalogMediaBindingPreparationAdapter,
        ...args
      ) {
        sweeps++;
        if (sweeps === 1) {
          firstSweep.release();
          await allowFirstDue.ready;
        }
        if (sweeps === 5) {
          checkedSweep.release();
          await allowShutdown.ready;
        }
        return selectDue.apply(this, args);
      });

      await startRealWorkers(app);
      await waitForSignal(firstSweep);
      expect(await readFaultCount(observer, sequence)).toBe(10);
      await expect(readReceipt(observer, schema, late.revisionId)).resolves.toBeUndefined();
      await writer.commitTransaction();
      allowFirstDue.release();

      await waitForSignal(checkedSweep, 8_000);
      const failedRows: IdentifierRow[] = await observer.query(
        `SELECT catalog_snapshot_id AS id FROM ${schema}.${RECEIPTS}
         WHERE catalog_snapshot_id = ANY($1::uuid[])`,
        [poisoned],
      );
      expect(failedRows).toEqual([]);
      expect(await readFaultCount(observer, sequence)).toBeGreaterThanOrEqual(10);
      expect({
        laterValid: (await readReceipt(observer, schema, healthyId))?.state,
        lateLower: (await readReceipt(observer, schema, late.revisionId))?.state,
      }).toEqual({ laterValid: 'COMPLETE', lateLower: 'COMPLETE' });
    } finally {
      allowFirstDue.release();
      allowShutdown.release();
      if (writer.isTransactionActive) await writer.rollbackTransaction();
      await writer.release();
      await app.close();
      appClosed = true;
      jest.restoreAllMocks();
      if (faultInstalled) {
        await observer.query(`
          DROP TRIGGER p7_test_block_leading_receipts ON ${schema}.${RECEIPTS};
          DROP FUNCTION ${schema}.p7_block_leading_receipts();
          DROP SEQUENCE ${schema}.p7_discovery_insert_failures
        `);
        // Drain this case's deliberately blocked rows so subsequent cases have independent due pages.
        const cleanup = new TypeOrmCatalogMediaBindingPreparationAdapter(observer);
        for (const revision of testRevisions) {
          await materializeTestReceipt(observer, schema, cleanup, revision);
        }
        for (const hint of await cleanup.findDue(null)) {
          if (testRevisions.includes(hint.catalogSnapshotId)) await cleanup.attempt(hint);
        }
      }
    }
  });

  it('R1 fairness due selection reattempts an older E while newer short tails keep arriving', async () => {
    const old = await seedLaterBinding(binding, 'VIDEO');
    const revision = old.catalogSnapshotId;
    const adapter = new TypeOrmCatalogMediaBindingPreparationAdapter(observer);
    await materializeTestReceipt(observer, schema, adapter, revision);
    const arrivals: string[] = [];
    for (let i = 0; i < 6; i++) {
      const arrival = await insertLaterPublication(
        binding,
        await insertBindingCourse(binding, [newBindingLesson(null)]),
      );
      arrivals.push(arrival.catalogSnapshotId);
      await materializeTestReceipt(observer, schema, adapter, arrival.catalogSnapshotId);
    }
    await observer.query(
      `UPDATE ${schema}.${RECEIPTS} SET next_attempt_at = '9999-01-01 00:00:00+00'
       WHERE catalog_snapshot_id = ANY($1::uuid[])`,
      [arrivals],
    );
    await observer.query(
      `UPDATE ${schema}.${RECEIPTS} SET next_attempt_at = '2000-01-01 00:00:00+00'
       WHERE catalog_snapshot_id = $1`,
      [revision],
    );
    const sequence = `${schema}.p7_due_retry_failures`;
    await observer.query(`
      CREATE SEQUENCE ${sequence};
      CREATE FUNCTION ${schema}.p7_block_old_retry() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.catalog_snapshot_id = '${revision}' AND NEW.state = 'RETRY_NOT_READY' THEN
          PERFORM nextval('${sequence}'::regclass);
          RAISE EXCEPTION 'P7 old retry bookkeeping fault' USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER p7_test_block_old_retry BEFORE UPDATE ON ${schema}.${RECEIPTS}
        FOR EACH ROW EXECUTE FUNCTION ${schema}.p7_block_old_retry()
    `);

    const lastArrivalSelected = deferredSignal();
    const releaseLast = deferredSignal();
    const selections: (readonly CatalogMediaBindingPreparationHint[])[] = [];
    const prototype = TypeOrmCatalogMediaBindingPreparationAdapter.prototype;
    const selectDue = prototype.findDue;
    const exposeArrival = async (position: number): Promise<void> => {
      const arrival = arrivals[position];
      if (arrival === undefined) return;
      await observer.query(
        `UPDATE ${schema}.${RECEIPTS}
         SET next_attempt_at = '2000-01-02 00:00:00+00'::timestamptz + $2::int * interval '1 microsecond'
         WHERE catalog_snapshot_id = $1`,
        [arrival, position],
      );
    };
    let reads = 0;
    const due = jest.spyOn(prototype, 'findDue').mockImplementation(async function (
      this: TypeOrmCatalogMediaBindingPreparationAdapter,
      ...args
    ) {
      const position = reads++;
      const selected = await selectDue.apply(this, args);
      selections.push(selected);
      // Make the next arrival visible before that poll can capture its selection bounds.
      await exposeArrival(position + 1);
      if (position === arrivals.length - 1) {
        lastArrivalSelected.release();
        await releaseLast.ready;
      }
      return selected;
    });
    try {
      await exposeArrival(0);
      await startRealWorkers(app);
      await waitForSignal(lastArrivalSelected, 10_000);
      expect(selections).toHaveLength(arrivals.length);
      for (const [index, selected] of selections.entries()) {
        expect(selected.length).toBeLessThan(20);
        expect(selected.map(({ catalogSnapshotId }) => catalogSnapshotId)).toContain(
          arrivals[index],
        );
      }
      for (const arrival of arrivals.slice(0, -1)) {
        await expect(readReceipt(observer, schema, arrival)).resolves.toMatchObject({
          state: 'COMPLETE',
        });
      }
      const lastArrival = arrivals.at(-1);
      if (lastArrival === undefined) throw new Error('Expected the last synthetic arrival.');
      await expect(readReceipt(observer, schema, lastArrival)).resolves.toMatchObject({
        state: 'PENDING',
        attempts: 0,
      });
      await expect(readReceipt(observer, schema, revision)).resolves.toMatchObject({
        state: 'PENDING',
        attempts: 0,
      });
      const failedRetryWrites = await readFaultCount(observer, sequence);
      expect(failedRetryWrites).toBeGreaterThanOrEqual(1);
      expect(failedRetryWrites).toBeGreaterThan(1);
    } finally {
      releaseLast.release();
      await app.close();
      appClosed = true;
      due.mockRestore();
      await observer.query(`
        DROP TRIGGER p7_test_block_old_retry ON ${schema}.${RECEIPTS};
        DROP FUNCTION ${schema}.p7_block_old_retry();
        DROP SEQUENCE ${sequence}
      `);
    }
  });

  it('bounds a receipted raw discovery window before exposing the eligible tail', async () => {
    const adapter = new TypeOrmCatalogMediaBindingPreparationAdapter(observer);
    const previous = await adapter.findDiscoveryUpperBound();
    const prefix: string[] = [];
    for (let batch = 0; batch < 8; batch++) {
      const targets = await Promise.all(
        Array.from({ length: 16 }, async () =>
          insertLaterPublication(
            binding,
            await insertBindingCourse(binding, [newBindingLesson(null)]),
          ),
        ),
      );
      prefix.push(...targets.map(({ catalogSnapshotId }) => catalogSnapshotId));
    }
    const receipts: IdentifierRow[] = await observer.query(
      `INSERT INTO ${schema}.${RECEIPTS} (catalog_snapshot_id, course_id, publication_history_id)
       SELECT published_revision_id, course_id, id FROM ${schema}.catalog_course_publication_history
       WHERE published_revision_id = ANY($1::uuid[]) AND transition_kind = 'LATER_PUBLICATION'
       RETURNING catalog_snapshot_id AS id`,
      [prefix],
    );
    expect(receipts.map(({ id }) => id).sort()).toEqual([...prefix].sort());
    const prefixEnd = await adapter.findDiscoveryUpperBound();
    if (prefixEnd === null) throw new Error('Expected a committed raw history ceiling.');

    const tail = await insertLaterPublication(
      binding,
      await insertBindingCourse(binding, [newBindingLesson(null)]),
    );
    const through = await adapter.findDiscoveryUpperBound();
    if (through === null) throw new Error('Expected a committed eligible tail.');
    expect(through).not.toEqual(prefixEnd);

    const first = await adapter.scanUnreceipted(previous, through);
    expect(first).toEqual({ hints: [], next: prefixEnd });
    const second = await adapter.scanUnreceipted(first.next, through);
    expect(second).toEqual({
      hints: [{ catalogSnapshotId: tail.catalogSnapshotId, courseId: tail.courseId, ...through }],
      next: null,
    });
  });
});

async function materializeTestReceipt(
  source: DataSource,
  schema: string,
  adapter: TypeOrmCatalogMediaBindingPreparationAdapter,
  revision: string,
): Promise<void> {
  const identities = await source.query<CatalogMediaBindingPreparationIdentity[]>(
    `SELECT published_revision_id AS "catalogSnapshotId", course_id AS "courseId",
            id AS "publicationHistoryId"
     FROM ${schema}.catalog_course_publication_history
     WHERE published_revision_id = $1 AND transition_kind = 'LATER_PUBLICATION'
     ORDER BY course_version LIMIT 1`,
    [revision],
  );
  const identity = identities[0];
  if (identity === undefined)
    throw new Error('Expected the committed synthetic publication history.');
  await adapter.materialize(identity);
}

async function readFaultCount(source: DataSource, sequence: string): Promise<number> {
  const rows: { readonly count: number }[] = await source.query(
    `SELECT CASE WHEN is_called THEN last_value::integer ELSE 0 END AS count FROM ${sequence}`,
  );
  return rows[0]?.count ?? 0;
}

function deferredSignal(): DeferredSignal {
  let release = (): void => {
    throw new Error('Signal was not initialized.');
  };
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

async function waitForSignal(signal: DeferredSignal, timeout = 5_000): Promise<void> {
  const cancel = new AbortController();
  try {
    await Promise.race([
      signal.ready,
      delay(timeout, undefined, { signal: cancel.signal }).then(() => {
        throw new Error('The worker did not reach the test barrier.');
      }),
    ]);
  } finally {
    cancel.abort();
  }
}

async function waitForBlockedCourse(source: DataSource, blocker: number): Promise<BlockingRow[]> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const rows: BlockingRow[] = await source.query(
      `WITH RECURSIVE blocked(pid) AS (
         SELECT $1::int
         UNION
         SELECT activity.pid
         FROM pg_stat_activity activity JOIN blocked ON blocked.pid = ANY(pg_blocking_pids(activity.pid))
         WHERE activity.datname = current_database() AND activity.wait_event_type = 'Lock'
       )
       SELECT activity.pid, activity.query
       FROM blocked JOIN pg_stat_activity activity USING (pid)
       WHERE activity.pid <> $1 AND activity.query LIKE '%catalog_courses%'`,
      [blocker],
    );
    if (rows.length === 1) return rows;
    await delay(10);
  }
  throw new Error('PostgreSQL did not observe direct-free acquisition waiting on the held Course.');
}

function pausePreparationCourseQuery(
  source: DataSource,
  courseId: string,
): PreparationCourseQueryBarrier {
  const reached = deferredSignal();
  const forward = deferredSignal();
  const create = source.createQueryRunner.bind(source);
  let lockTimeout: unknown;
  let databaseError: unknown;
  const factory = jest.spyOn(source, 'createQueryRunner').mockImplementationOnce((mode) => {
    const runner = create(mode);
    const query = runner.query.bind(runner);
    jest.spyOn(runner, 'query').mockImplementation(async (...args) => {
      if (
        !/\bcatalog_courses\b[\s\S]*\bFOR UPDATE\b/iu.test(args[0]) ||
        !args[1]?.includes(courseId)
      ) {
        return query(...args);
      }
      const settings: LockTimeoutRow[] = await query('SHOW lock_timeout');
      lockTimeout = settings[0]?.lock_timeout;
      reached.release();
      await forward.ready;
      try {
        return await query(...args);
      } catch (error) {
        databaseError = error;
        throw error;
      }
    });
    return runner;
  });
  return {
    reached,
    release: () => forward.release(),
    restore: () => factory.mockRestore(),
    get lockTimeout(): unknown {
      return lockTimeout;
    },
    get databaseError(): unknown {
      return databaseError;
    },
  };
}

async function startRealWorkers(app: INestApplication): Promise<void> {
  // Bootstrap still opens the real listener and starts the real worker providers through DI.
  // Capture only the already-created mounted app and constrain its socket to loopback.
  const create = jest.spyOn(NestFactory, 'create').mockResolvedValueOnce(app);
  const adapter = app.getHttpAdapter();
  const listen = adapter.listen.bind(adapter);
  const bind = jest
    .spyOn(adapter, 'listen')
    .mockImplementation((port, hostOrCallback, callback) =>
      listen(port, '127.0.0.1', typeof hostOrCallback === 'function' ? hostOrCallback : callback),
    );
  try {
    await bootstrap();
  } finally {
    bind.mockRestore();
    create.mockRestore();
  }
}

async function readReceipt(
  source: DataSource,
  schema: string,
  revision: string,
): Promise<ReceiptRow | undefined> {
  const rows: ReceiptRow[] = await source.query(
    `SELECT state, attempts, course_id, publication_history_id, abi_version, facts_digest,
       membership_count, binding_count, absence_count FROM ${schema}.${RECEIPTS}
     WHERE catalog_snapshot_id = $1`,
    [revision],
  );
  expect(rows.length).toBeLessThanOrEqual(1);
  return rows[0];
}

async function waitForReceipt(
  source: DataSource,
  schema: string,
  revision: string,
  expected: string,
): Promise<ReceiptRow | undefined> {
  const deadline = Date.now() + 10_000;
  let row = await readReceipt(source, schema, revision);
  while (row?.state !== expected && Date.now() < deadline) {
    await delay(75);
    row = await readReceipt(source, schema, revision);
  }
  expect(row?.state).toBe(expected);
  return row;
}

async function readBindings(
  source: DataSource,
  schema: string,
  revision: string,
): Promise<BoundFacts[]> {
  return source.query(
    `SELECT stable_lesson_id, content_provenance_id, content_ref, lesson_content_version::text
     FROM ${schema}.catalog_media_bindings WHERE catalog_snapshot_id = $1 ORDER BY stable_lesson_id`,
    [revision],
  );
}

async function seedLaterBinding(
  database: BindingDatabase,
  kind: FixtureMediaKind,
): Promise<BindingCourse> {
  const initial = await insertBindingCourse(database, [newBindingLesson(kind)]);
  const revision = await insertLaterPublication(database, initial);
  const lesson = {
    ...revision.lesson,
    contentRef: `opaque:🧪;Ω:${randomUUID()} `,
    lessonContentVersion: 0,
  };
  await insertMediaAssociation(database, revision, lesson);
  return { ...revision, lesson };
}

async function assertOneBindingDigest(
  source: DataSource,
  schema: string,
  target: BindingCourse,
): Promise<void> {
  const { contentProvenanceId, contentRef, stableLessonId } = target.lesson;
  if (contentProvenanceId === null) throw new Error('Expected non-null Unicode provenance.');
  const provenance = Buffer.from(contentProvenanceId, 'utf8');
  const reference = Buffer.from(contentRef, 'utf8');
  const frame = Buffer.concat([
    Buffer.from(`CMB-P7-PREP/v1\nU36:${stableLessonId}S${provenance.length}:`),
    provenance,
    Buffer.from(`S4:TEXTRS${reference.length}:`),
    reference,
    Buffer.from('S4:TEXTV0;\n'),
  ]);
  expect(reference.length).toBeGreaterThan(contentRef.length);
  await expect(readReceipt(source, schema, target.catalogSnapshotId)).resolves.toMatchObject({
    abi_version: 'CMB-P7-PREP/v1',
    facts_digest: createHash('sha256').update(frame).digest('hex'),
  });
}

async function prepareOne(
  adapter: TypeOrmCatalogMediaBindingPreparationAdapter,
  revision: string,
): Promise<void> {
  const candidate = (await adapter.findUnreceipted()).find(
    (row) => row.catalogSnapshotId === revision,
  );
  if (candidate === undefined) throw new Error('No eligible committed publication was discovered.');
  await adapter.materialize(candidate);
  const hint = (await adapter.findDue(null)).find((row) => row.catalogSnapshotId === revision);
  if (hint === undefined) throw new Error('No operational pending receipt became due.');
  await adapter.attempt(hint);
}

async function purchase(
  app: INestApplication,
  source: DataSource,
  schemaName: string,
  courseId: string,
): Promise<PaidCapture> {
  const actor = await signIn(app);
  await new CurrentCartDatabase(source, schemaName).fund(actor.id, 100);
  await addCourse(app, actor, courseId).expect(201);
  const reservation = await reserveCurrentCart(app, actor).expect(201);
  const orderId: unknown = reservation.body.data?.orderId;
  if (typeof orderId !== 'string') throw new Error('Purchase did not create an order.');
  const capture = await postTerminal(app, actor, orderId, 'capture').expect(200);
  expect(capture.body.data).toMatchObject({ orderId, status: 'CAPTURED', totalMinorUnits: 25 });
  return { orderId };
}

async function insertActor(
  source: DataSource,
  schema: string,
  capability: FixtureCapability,
): Promise<string> {
  const id = randomUUID();
  await source.transaction(async (manager) => {
    await manager.query(
      `INSERT INTO ${schema}.identity_users (id, normalized_email, password_hash, created_at, updated_at)
       VALUES ($1, $2, 'test-hash', clock_timestamp(), clock_timestamp())`,
      [id, `p7-preparation-${id}@example.test`],
    );
    await manager.query(
      `INSERT INTO ${schema}.identity_access_capabilities (user_id, capability, active)
       VALUES ($1, $2, true)`,
      [id, capability],
    );
  });
  return id;
}

async function publishInitial(
  service: CatalogAuthoringService,
  owner: string,
  moderator: string,
  priceAmount = 0,
): Promise<CoursePublication> {
  const created = await service.create({
    actorId: owner,
    snapshot: {
      title: 'Published source',
      description: null,
      priceAmount,
      priceCurrency: 'USD',
      lessons: [
        { title: 'First lesson', order: 0, contentProvenanceId: null },
        { title: 'Second lesson', order: 1, contentProvenanceId: null },
      ],
    },
  });
  if (created.kind !== 'created' || created.course.currentInitialCandidateId === null) {
    throw new Error(`Initial authoring failed: ${created.kind}`);
  }
  const target = {
    courseId: created.course.courseId,
    revisionId: created.course.currentInitialCandidateId,
  };
  await expect(service.submit({ ...target, actorId: owner })).resolves.toMatchObject({
    kind: 'submitted',
  });
  await expect(
    service.review({
      ...target,
      actorId: moderator,
      decision: 'ACCEPT',
      resolvedClassification: null,
      reason: null,
    }),
  ).resolves.toMatchObject({ kind: 'reviewed' });
  const published = await service.publish({
    ...target,
    actorId: moderator,
    expectedCourseVersion: created.course.courseVersion,
  });
  if (published.kind !== 'published') {
    throw new Error(`Initial publication failed: ${published.kind}`);
  }
  return published.publication;
}

async function publishMinor(
  service: CatalogAuthoringService,
  source: DataSource,
  schema: string,
  initial: CoursePublication,
  owner: string,
  moderator: string,
  priceAmount = 0,
): Promise<CoursePublication> {
  const members: LessonIdentityRow[] = await source.query(
    `SELECT stable_lesson_id FROM ${schema}.catalog_course_revision_lessons
     WHERE course_revision_id = $1 ORDER BY lesson_order`,
    [initial.publishedRevisionId],
  );
  expect(members).toHaveLength(2);
  const requested = await service.requestLater({
    actorId: owner,
    courseId: initial.courseId,
    basePublishedRevisionId: initial.publishedRevisionId,
    snapshot: {
      title: 'Later correction',
      description: null,
      priceAmount,
      priceCurrency: 'USD',
      lessons: members.map(({ stable_lesson_id }, order) => ({
        stableLessonId: stable_lesson_id,
        title: `Corrected lesson ${order + 1}`,
        order,
        contentProvenanceId: null,
      })),
    },
  });
  if (requested.kind !== 'requested') {
    throw new Error(`Later authoring failed: ${requested.kind}`);
  }
  const target = { courseId: initial.courseId, revisionId: requested.revision.revisionId };
  await expect(service.submitLater({ ...target, actorId: owner })).resolves.toMatchObject({
    kind: 'submitted',
  });
  await expect(
    service.reviewLater({
      ...target,
      actorId: moderator,
      decision: 'ACCEPT',
      resolvedClassification: 'MINOR',
      reason: null,
    }),
  ).resolves.toMatchObject({
    kind: 'reviewed',
    revision: { lifecycle: 'ACCEPTED', resolvedClassification: 'MINOR' },
  });
  const published = await service.publishLater({
    ...target,
    actorId: moderator,
    expectedCourseVersion: initial.courseVersion,
  });
  if (published.kind !== 'published') {
    throw new Error(`Later publication failed: ${published.kind}`);
  }
  return published.publication;
}

async function readSeal(
  source: DataSource,
  schema: string,
  revisionId: string,
): Promise<SealCounts[]> {
  return source.query(
    `SELECT membership_count, binding_count, absence_count
     FROM ${schema}.catalog_media_binding_seals WHERE catalog_snapshot_id = $1`,
    [revisionId],
  );
}

async function waitForSeal(
  source: DataSource,
  schema: string,
  revisionId: string,
): Promise<SealCounts[]> {
  const deadline = Date.now() + 5_000;
  let seals = await readSeal(source, schema, revisionId);
  while (seals.length === 0 && Date.now() < deadline) {
    await delay(100);
    seals = await readSeal(source, schema, revisionId);
  }
  return seals;
}

async function assertNoAcquisition(source: DataSource, schema: string): Promise<void> {
  await expect(
    source.query(
      `SELECT (SELECT count(*)::int FROM ${schema}.commerce_orders) AS orders,
        (SELECT count(*)::int FROM ${schema}.learning_direct_free_acquisition_requests) AS direct_free,
        (SELECT count(*)::int FROM ${schema}.learning_enrollments) AS enrollments`,
    ),
  ).resolves.toEqual([{ orders: 0, direct_free: 0, enrollments: 0 }]);
}

async function loopbackPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        reject(new Error('Expected a loopback address.'));
        return;
      }
      server.close((error) => {
        if (error === undefined) resolvePort(address.port);
        else reject(error);
      });
    });
  });
}
