import { randomUUID } from 'node:crypto';

import { type INestApplication, Module } from '@nestjs/common';
import { DataSource, type EntityManager, QueryFailedError, type QueryRunner } from 'typeorm';

import {
  CatalogMediaBindingInvariantError,
  type CatalogMediaBindingReadResult,
  type ResolveCatalogMediaBindingInput,
} from '../../src/modules/catalog/application/contracts/catalog-media-binding.contracts';
import { TypeOrmCatalogCourseRepository } from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-catalog-course.repository';
import { TypeOrmCatalogLearningSnapshotFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-learning-snapshot.factory';
import { TypeOrmCatalogMediaBindingFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-media-binding.factory';
import { TypeOrmCatalogSelectedMinorReadinessFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-selected-minor-readiness.factory';
import { IdentityDatabaseModule } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database.module';
import type {
  LearningSelectedMinorReadinessBranchInput,
  ResolveLearningMediaAccessInput,
  ResolveLearningMediaAccessResult,
} from '../../src/modules/learning/application/contracts/learning-media-access.contracts';
import {
  LEARNING_MEDIA_ACCESS_PORT,
  type LearningMediaAccessPort,
} from '../../src/modules/learning/application/interfaces/learning-media-access.port';
import { LearningCapturedAcquisitionScopeFactory } from '../../src/modules/learning/infrastructure/persistence/learning-captured-acquisition-scope.factory';
import { LearningMediaAccessInfrastructureModule } from '../../src/modules/learning/infrastructure/persistence/learning-media-access-infrastructure.module';
import { LearningSelectedMinorReadinessBranchFactory } from '../../src/modules/learning/infrastructure/persistence/learning-selected-minor-readiness-branch.factory';
import { insertMediaAssociation, newBindingLesson } from '../catalog/catalog-media-binding.fixture';
import { backendPid } from '../fixtures/catalog-publication-lock.fixture';
import {
  BINDINGS,
  completePreparation,
  mutateBeyondGuard,
  observeCmb,
  observeSql,
  type ObservedSql,
  preparationRows,
  RECEIPTS,
  SEALS,
  startPreparation,
  UNPREPARED,
  withMalformedCompleteReceipt,
} from './learning-media-access-p7.fixture';
import {
  afterRunnerQuery,
  awaitTestLatch,
  captureFor,
  expectDatabaseBlock,
  type FixtureCourse,
  type FixtureLesson,
  insertIdentity,
  type LearningDatabase,
  publishInitialFixture,
  publishLaterFixture,
  releaseLearningRunner,
  restrictLearningCourse,
  startLearningApplication,
  startLearningDatabase,
  testLatch,
} from './learning.fixture';

const ENROLLMENT_LOCK = /learning_enrollments[\s\S]*for update/u;
const COURSE_LOCK = /catalog_courses[\s\S]*for update/u;
const EXACT_READ_MARKER = '/* catalog-selected-minor-readiness-exact */';

interface MediaFixture {
  readonly course: FixtureCourse;
  readonly actorId: string;
  readonly target: string;
  readonly lesson: FixtureLesson;
  readonly neighborId: string;
}

@Module({ imports: [IdentityDatabaseModule, LearningMediaAccessInfrastructureModule] })
class LearningMediaTestModule {}

describe('Learning internal media access with the real CMB export', () => {
  let app: INestApplication;
  let database: LearningDatabase;
  let port: LearningMediaAccessPort;

  beforeAll(async () => {
    database = await startLearningDatabase();
    await database.source.query(
      `CREATE TABLE ${database.schema}.learning_test_media_effects (id uuid PRIMARY KEY)`,
    );
    app = await startLearningApplication(database.source, LearningMediaTestModule);
    port = app.get<LearningMediaAccessPort>(LEARNING_MEDIA_ACCESS_PORT);
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      jest.restoreAllMocks();
      await database?.close();
    }
  });

  it('LAP-AC-09: authorizes using the precise binding visible exclusively to its own PostgreSQL manager', async () => {
    const fixture = await makeFixture();
    await database.source.query(
      `INSERT INTO ${database.schema}.learning_lesson_progress
         (learner_id, acquired_course_revision_id, stable_lesson_id, completed_at)
       VALUES ($1, $2, $3, '2026-12-12T00:00:00Z')`,
      [fixture.actorId, fixture.course.revisionId, fixture.lesson.id],
    );
    const before = await learningRows(database);
    expect(before.enrollments).toContainEqual(
      expect.objectContaining({
        enrollment_id: fixture.target,
        status: 'ACTIVE',
      }),
    );
    expect(before.progress).toContainEqual(
      expect.objectContaining({
        learner_id: fixture.actorId,
        acquired_course_revision_id: fixture.course.revisionId,
        stable_lesson_id: fixture.lesson.id,
        completed_at: new Date('2026-12-12T00:00:00Z'),
      }),
    );
    const trace: ObservedSql[] = [];
    const source = app.get(DataSource);
    const originalRunner = source.createQueryRunner.bind(source);
    const appTrace = jest.spyOn(source, 'createQueryRunner').mockImplementation((mode) => {
      const runner = originalRunner(mode);
      afterRunnerQuery(runner, (sql, args) => {
        trace.push({ runner, sql, args });
      });
      return runner;
    });
    const actualExport = TypeOrmCatalogMediaBindingFactory.createMediaReadExport.bind(
      TypeOrmCatalogMediaBindingFactory,
    );
    const resolveRequests: ResolveCatalogMediaBindingInput[] = [];
    const contentRef = `Learning-M-only-${randomUUID()}`;
    const privateProvenance = fixture.lesson.provenance;
    const expectedKey = {
      catalogSnapshotId: fixture.course.revisionId,
      stableLessonId: fixture.lesson.id,
    };
    const exportSpy = jest
      .spyOn(TypeOrmCatalogMediaBindingFactory, 'createMediaReadExport')
      .mockImplementation(async (input) => {
        const runner = input.manager.queryRunner;
        if (runner === undefined) throw new Error('Expected the active Learning manager.');
        expect(runner.isTransactionActive).toBe(true);
        const snapshotIndex = trace.findIndex(
          ({ runner: observed, sql }) => observed === runner && COURSE_LOCK.test(sql),
        );
        const enrollmentIndex = trace.findIndex(
          ({ runner: observed, sql, args }) =>
            observed === runner &&
            ENROLLMENT_LOCK.test(sql) &&
            args.includes(fixture.actorId) &&
            args.includes(fixture.target),
        );
        const lessonIndex = trace.findIndex(
          ({ runner: observed, sql, args }) =>
            observed === runner &&
            /catalog_course_revision_lessons/u.test(sql) &&
            args.includes(fixture.course.revisionId),
        );
        expect(snapshotIndex).toBeGreaterThanOrEqual(0);
        expect(lessonIndex).toBeGreaterThan(snapshotIndex);
        expect(enrollmentIndex).toBeGreaterThan(lessonIndex);
        await putBinding(input.manager, fixture.course, fixture.lesson, contentRef);
        await database.source.transaction(async (outside) => {
          if (outside.queryRunner === undefined)
            throw new Error('Expected an independent PostgreSQL manager.');
          expect(await backendPid(outside.queryRunner)).not.toBe(await backendPid(runner));
          const { readPort } = await actualExport({ manager: outside });
          await expect(readPort.resolve(expectedKey)).resolves.toEqual({ kind: 'ABSENT' });
        });
        const exported = await actualExport(input);
        return {
          readPort: {
            resolve: async (readRequest) => {
              resolveRequests.push(readRequest);
              expect(Object.hasOwn(readRequest, 'expectedLessonContentVersion')).toBe(false);
              expect(readRequest).toStrictEqual(expectedKey);
              await expect(
                exported.readPort.resolve({ ...readRequest, stableLessonId: fixture.neighborId }),
              ).resolves.toEqual({ kind: 'ABSENT' });
              return exported.readPort.resolve(readRequest);
            },
          },
        };
      });
    try {
      const result = await port.resolve({
        actorId: fixture.actorId,
        enrollmentTarget: fixture.target,
        stableLessonId: fixture.lesson.id,
      });
      expect(result).toStrictEqual({
        kind: 'AUTHORIZED',
        context: {
          enrollmentTarget: fixture.target,
          courseId: fixture.course.id,
          acquiredCourseRevisionId: fixture.course.revisionId,
          authorizedContentRevisionId: fixture.course.revisionId,
          stableLessonId: fixture.lesson.id,
          contentRef,
          lessonContentVersion: 0,
          contentKind: 'TEXT',
        },
      });
      expect(JSON.stringify(result)).not.toContain(privateProvenance);
      expect(exportSpy).toHaveBeenCalledTimes(1);
      expect(resolveRequests).toEqual([expectedKey]);
      const starts = trace.filter(({ sql }) => /^start transaction/u.test(sql));
      expect(starts).toHaveLength(1);
      const start = starts[0];
      if (start === undefined) throw new Error('Expected one Learning transaction.');
      const hintIndex = trace.findIndex(
        ({ sql, args }) =>
          /learning_enrollments/u.test(sql) &&
          !ENROLLMENT_LOCK.test(sql) &&
          args.includes(fixture.actorId) &&
          args.includes(fixture.target),
      );
      expect(hintIndex).toBeGreaterThanOrEqual(0);
      expect(hintIndex).toBeLessThan(trace.indexOf(start));
      expect(trace[hintIndex]?.runner).not.toBe(start.runner);
      expect(
        trace.filter(
          ({ runner, sql }) =>
            runner === start.runner && /^\s*(insert|update|delete) [\s\S]*learning_/u.test(sql),
        ),
      ).toEqual([]);
      await expect(learningRows(database)).resolves.toEqual(before);
    } finally {
      exportSpy.mockRestore();
      appTrace.mockRestore();
    }
  });

  it('LAP-AC-09: denies hidden, restricted, nonmember and missing-binding targets without a reason lookup', async () => {
    const fixture = await makeFixture();
    const owner = {
      actorId: fixture.actorId,
      enrollmentTarget: fixture.target,
      stableLessonId: fixture.lesson.id,
    };
    const actualFactory = TypeOrmCatalogLearningSnapshotFactory.withManager.bind(
      TypeOrmCatalogLearningSnapshotFactory,
    );
    const publicReason = jest.fn(() => {
      throw new Error('Internal access attempted an external buyer-reason lookup.');
    });
    const catalog = jest
      .spyOn(TypeOrmCatalogLearningSnapshotFactory, 'withManager')
      .mockImplementation((manager) => ({
        ...actualFactory(manager),
        restriction: { resolve: publicReason },
      }));
    const exported = jest.spyOn(TypeOrmCatalogMediaBindingFactory, 'createMediaReadExport');
    try {
      await expect(port.resolve({ ...owner, actorId: randomUUID() })).resolves.toEqual({
        kind: 'DENIED',
        denial: 'TARGET_HIDDEN',
      });
      await expect(port.resolve({ ...owner, stableLessonId: randomUUID() })).resolves.toEqual({
        kind: 'DENIED',
        denial: 'MEMBERSHIP_DENIED',
      });
      expect(exported).not.toHaveBeenCalled();
      await expect(port.resolve(owner)).resolves.toEqual({
        kind: 'DENIED',
        denial: 'BINDING_ABSENT',
      });
      expect(exported).toHaveBeenCalledTimes(1);
      await database.source.transaction((manager) =>
        restrictLearningCourse(manager, fixture.course, [fixture.lesson.id]),
      );
      await expect(port.resolve(owner)).resolves.toEqual({
        kind: 'DENIED',
        denial: 'RESTRICTION_DENIED',
      });
      expect(exported).toHaveBeenCalledTimes(1);
      expect(publicReason).not.toHaveBeenCalled();
    } finally {
      exported.mockRestore();
      catalog.mockRestore();
    }
  });

  it('LAP-AC-09: an unexpected mismatch on omission rolls back and converts to a cause-free result', async () => {
    const fixture = await makeFixture();
    const sentinel = randomUUID();
    const actualCmb = TypeOrmCatalogMediaBindingFactory.createMediaReadExport.bind(
      TypeOrmCatalogMediaBindingFactory,
    );
    let actualMismatch = false;
    const exported = jest
      .spyOn(TypeOrmCatalogMediaBindingFactory, 'createMediaReadExport')
      .mockImplementation(async (input) => {
        const original = await actualCmb(input);
        await input.manager.query(
          `INSERT INTO ${database.schema}.learning_test_media_effects (id) VALUES ($1)`,
          [sentinel],
        );
        await putBinding(input.manager, fixture.course, fixture.lesson, 'rollback-probe');
        return {
          readPort: {
            resolve: async (key) => {
              expect(Object.hasOwn(key, 'expectedLessonContentVersion')).toBe(false);
              const mismatch = await original.readPort.resolve({
                ...key,
                expectedLessonContentVersion: 19,
              });
              expect(mismatch).toEqual({ kind: 'VERSION_MISMATCH' });
              actualMismatch = true;
              return mismatch;
            },
          },
        };
      });
    try {
      await expect(
        port.resolve({
          actorId: fixture.actorId,
          enrollmentTarget: fixture.target,
          stableLessonId: fixture.lesson.id,
        }),
      ).resolves.toStrictEqual({ kind: 'UNAVAILABLE' });
      expect(actualMismatch).toBe(true);
      await expect(
        database.source.query(
          `SELECT id FROM ${database.schema}.learning_test_media_effects WHERE id = $1`,
          [sentinel],
        ),
      ).resolves.toEqual([]);
      await database.source.transaction(async (manager) => {
        const { readPort } = await actualCmb({ manager });
        await expect(
          readPort.resolve({
            catalogSnapshotId: fixture.course.revisionId,
            stableLessonId: fixture.lesson.id,
          }),
        ).resolves.toEqual({ kind: 'ABSENT' });
      });
    } finally {
      exported.mockRestore();
    }
  });

  it('LAP-AC-09: direct R/M use exact CMB and selected MINOR with unavailable P7 makes no CMB fallback', async () => {
    const fixture = await makeFixture();
    const historicalRef = 'direct-historical-R';
    const minorRef = 'direct-acquired-M';
    await database.source.transaction((manager) =>
      putBinding(manager, fixture.course, fixture.lesson, historicalRef),
    );
    const originalFactory = LearningSelectedMinorReadinessBranchFactory.prototype.createForManager;
    const called: LearningSelectedMinorReadinessBranchInput[] = [];
    const branch = jest
      .spyOn(LearningSelectedMinorReadinessBranchFactory.prototype, 'createForManager')
      .mockImplementation(function (this: LearningSelectedMinorReadinessBranchFactory, input) {
        const real = originalFactory.call(this, input);
        return {
          branch: {
            resolve: (request) => {
              called.push(request);
              return real.branch.resolve(request);
            },
          },
        };
      });
    const cmb = observeCmb();
    try {
      const base = { actorId: fixture.actorId, stableLessonId: fixture.lesson.id };
      await expect(
        port.resolve({ ...base, enrollmentTarget: fixture.target }),
      ).resolves.toMatchObject({
        kind: 'AUTHORIZED',
        context: {
          authorizedContentRevisionId: fixture.course.revisionId,
          contentRef: historicalRef,
        },
      });
      const minor = await publishLaterFixture(
        database.source,
        fixture.course,
        'MINOR',
        fixture.course.lessons,
      );
      const minorTarget = await enroll(fixture.actorId, minor);
      await database.source.transaction((manager) =>
        putBinding(manager, minor, fixture.lesson, minorRef),
      );
      await expect(port.resolve({ ...base, enrollmentTarget: minorTarget })).resolves.toMatchObject(
        {
          kind: 'AUTHORIZED',
          context: { authorizedContentRevisionId: minor.revisionId, contentRef: minorRef },
        },
      );
      expect(called).toEqual([]);
      expect(cmb.factory).toHaveBeenCalledTimes(2);
      expect(cmb.calls.map(({ key }) => key)).toStrictEqual([
        { catalogSnapshotId: fixture.course.revisionId, stableLessonId: fixture.lesson.id },
        { catalogSnapshotId: minor.revisionId, stableLessonId: fixture.lesson.id },
      ]);
      const direct = await preparationRows(database, minor);
      expect(direct.receipts).toStrictEqual([]);
      const { due, producer } = await startPreparation(database, minor);
      await producer.recordFailure({ observed: due, outcome: 'UNAVAILABLE' });
      const controlled = await preparationRows(database, minor);
      expect(controlled.receipts).toMatchObject([{ state: 'RETRY_UNAVAILABLE' }]);
      await expect(port.resolve({ ...base, enrollmentTarget: fixture.target })).resolves.toEqual({
        kind: 'UNAVAILABLE',
      });
      expect(called).toEqual([
        {
          acquiredCourseRevisionId: fixture.course.revisionId,
          effectiveCourseRevisionId: minor.revisionId,
          stableLessonId: fixture.lesson.id,
        },
      ]);
      expect(cmb.factory).toHaveBeenCalledTimes(2);
      expect(cmb.calls).toHaveLength(2);
      await expect(preparationRows(database, minor)).resolves.toStrictEqual(controlled);
    } finally {
      cmb.factory.mockRestore();
      branch.mockRestore();
    }
  });

  it('selected valid unprepared MINOR is not ready and makes no CMB read', async () => {
    const { fixture, effective } = await publishSelectedMinor();
    const read = jest.spyOn(TypeOrmCatalogMediaBindingFactory, 'createMediaReadExport');
    try {
      const before = await preparationRows(database, effective);
      expect(before).toStrictEqual(UNPREPARED);
      const result = await port.resolve(readFor(fixture));
      expect(read).not.toHaveBeenCalled();
      await expect(preparationRows(database, effective)).resolves.toStrictEqual(before);
      expect(result).toStrictEqual({ kind: 'DENIED', denial: 'BINDING_NOT_READY' });
    } finally {
      read.mockRestore();
    }
  });

  it.each(['MISSING', 'PENDING', 'RETRY_NOT_READY'] as const)(
    'a compatible acquisition seal stays not ready for receipt state %s',
    async (state) => {
      const { fixture, effective } = await publishSelectedMinor();
      await expect(
        database.source.transaction(async (manager) =>
          TypeOrmCatalogMediaBindingFactory.withManager(manager).sealService.sealForAcquisition({
            catalogSnapshotId: effective.revisionId,
          }),
        ),
      ).resolves.toMatchObject({
        kind: 'SEALED',
        membershipCount: 2,
        bindingCount: 1,
        absenceCount: 1,
      });
      if (state !== 'MISSING') {
        const { due, producer } = await startPreparation(database, effective);
        if (state === 'RETRY_NOT_READY')
          await producer.recordFailure({ observed: due, outcome: 'NOT_READY' });
      }
      const before = await preparationRows(database, effective);
      expect(before).toMatchObject({
        receipts: state === 'MISSING' ? [] : [{ state }],
        seals: [{ membership_count: 2, binding_count: 1, absence_count: 1 }],
        bindings: [{ stable_lesson_id: fixture.lesson.id }],
        enrollments: [],
        directFree: [],
        paidItems: [],
      });
      const cmb = observeCmb();
      try {
        await expect(port.resolve(readFor(fixture))).resolves.toStrictEqual({
          kind: 'DENIED',
          denial: 'BINDING_NOT_READY',
        });
        expect(cmb.factory).not.toHaveBeenCalled();
        await expect(preparationRows(database, effective)).resolves.toStrictEqual(before);
      } finally {
        cmb.factory.mockRestore();
      }
    },
  );

  it('integrity-unavailable receipt fails closed before CMB', async () => {
    const { fixture, effective } = await publishSelectedMinor();
    const { due, producer } = await startPreparation(database, effective);
    await producer.recordFailure({ observed: due, outcome: 'INTEGRITY_UNAVAILABLE' });
    expect((await preparationRows(database, effective)).receipts).toMatchObject([
      { state: 'INTEGRITY_UNAVAILABLE' },
    ]);
    await expectPreCmbUnavailable({ fixture, effective });
  });

  it('a COMPLETE receipt attached to a different publication fails before CMB', async () => {
    const target = await publishSelectedMinor();
    const { fixture, effective } = target;
    const origin = await completePreparation(database, effective);
    await mutateBeyondGuard(
      database,
      RECEIPTS,
      'trg_catalog_media_prep_guard',
      async (manager, table) => {
        await manager.query(
          `UPDATE ${table}
         SET publication_history_id = (SELECT id FROM ${database.schema}.catalog_course_publication_history
            WHERE published_revision_id = $2 AND transition_kind = 'FIRST_PUBLICATION')
         WHERE catalog_snapshot_id = $1`,
          [effective.revisionId, fixture.course.revisionId],
        );
      },
    );
    expect((await preparationRows(database, effective)).receipts).toMatchObject([
      {
        state: 'COMPLETE',
        publication_history_id: expect.not.stringMatching(origin.publicationHistoryId),
      },
    ]);
    await expectPreCmbUnavailable(target);
  });

  it.each(['abi_version', 'facts_digest'] as const)(
    'malformed stored %s fails closed before CMB',
    async (fact) => {
      const target = await publishSelectedMinor();
      await completePreparation(database, target.effective);
      await withMalformedCompleteReceipt(database, target.effective, fact, async () => {
        expect((await preparationRows(database, target.effective)).receipts).toMatchObject([
          { state: 'COMPLETE', [fact]: 'p7-test-malformed' },
        ]);
        await expectPreCmbUnavailable(target);
      });
    },
  );

  it('reads only the requested member using a syntactically valid stored digest', async () => {
    const { fixture, effective, contentRef } = await publishSelectedMinor();
    await completePreparation(database, effective);
    const storedDigest = '0'.repeat(64);
    const original = (await preparationRows(database, effective)).receipts;
    expect(original).not.toMatchObject([{ facts_digest: storedDigest }]);
    await mutateBeyondGuard(
      database,
      RECEIPTS,
      'trg_catalog_media_prep_guard',
      async (manager, table) => {
        await manager.query(
          `UPDATE ${table} SET facts_digest = $2 WHERE catalog_snapshot_id = $1`,
          [effective.revisionId, storedDigest],
        );
      },
    );
    const before = await preparationRows(database, effective);
    expect(before.receipts).toMatchObject([{ facts_digest: storedDigest }]);
    const cmb = observeCmb();
    try {
      await expect(port.resolve(readFor(fixture))).resolves.toMatchObject({
        kind: 'AUTHORIZED',
        context: { authorizedContentRevisionId: effective.revisionId, contentRef },
      });
      expect(cmb.calls.map(({ key }) => key)).toStrictEqual([
        { catalogSnapshotId: effective.revisionId, stableLessonId: fixture.lesson.id },
      ]);
      await expect(preparationRows(database, effective)).resolves.toStrictEqual(before);
    } finally {
      cmb.factory.mockRestore();
    }
  });

  it('a seal count partition that contradicts the COMPLETE receipt fails before CMB', async () => {
    const target = await publishSelectedMinor();
    await completePreparation(database, target.effective);
    await mutateBeyondGuard(
      database,
      SEALS,
      'trg_catalog_media_binding_seal_immutable',
      async (manager, table) => {
        await manager.query(
          `UPDATE ${table} SET binding_count = 2, absence_count = 0 WHERE catalog_snapshot_id = $1`,
          [target.effective.revisionId],
        );
      },
    );
    expect((await preparationRows(database, target.effective)).seals).toMatchObject([
      { membership_count: 2, binding_count: 2, absence_count: 0 },
    ]);
    await expectPreCmbUnavailable(target);
  });

  it.each([
    ['missing', 'DELETE FROM', ''],
    ['wrong provenance', 'UPDATE', "SET content_provenance_id = 'p7-test-contradictory'"],
    ['wrong source kind', 'UPDATE', "SET content_kind = 'VIDEO'"],
  ] as const)(
    'a required binding with a %s fault fails before the first CMB read',
    async (variant, statement, assignment) => {
      const target = await publishSelectedMinor();
      const { effective, fixture } = target;
      await completePreparation(database, effective);
      await mutateBeyondGuard(
        database,
        BINDINGS,
        'trg_catalog_media_binding_immutable',
        async (manager, table) => {
          await manager.query(
            `${statement} ${table} ${assignment} WHERE catalog_snapshot_id = $1 AND stable_lesson_id = $2`,
            [effective.revisionId, fixture.lesson.id],
          );
        },
      );
      const { bindings } = await preparationRows(database, effective);
      switch (variant) {
        case 'missing':
          expect(bindings).toStrictEqual([]);
          break;
        case 'wrong provenance':
          expect(bindings).toMatchObject([{ content_provenance_id: 'p7-test-contradictory' }]);
          break;
        case 'wrong source kind':
          expect(bindings).toMatchObject([{ content_kind: 'VIDEO' }]);
          break;
      }
      await expectPreCmbUnavailable(target);
    },
  );

  it('a true-null mixed member with a contradictory binding fails before CMB', async () => {
    const target = await publishSelectedMinor();
    const { effective, fixture } = target;
    await completePreparation(database, effective);
    await mutateBeyondGuard(
      database,
      BINDINGS,
      'trg_catalog_media_binding_check_member',
      async (manager, table) => {
        await manager.query('SET CONSTRAINTS ALL IMMEDIATE');
        await manager.query(
          `INSERT INTO ${table}
           (catalog_snapshot_id, stable_lesson_id, content_provenance_id, content_ref, lesson_content_version, content_kind)
         VALUES ($1, $2, 'p7-test-contradictory', 'p7-test-contradictory-ref', 0, 'TEXT')`,
          [effective.revisionId, fixture.neighborId],
        );
      },
    );
    expect((await preparationRows(database, effective)).bindings).toContainEqual(
      expect.objectContaining({ stable_lesson_id: fixture.neighborId }),
    );
    await expectPreCmbUnavailable(target, fixture.neighborId);
  });

  it('rejects wrong owners, missing membership and restrictions before selected readiness', async () => {
    const { fixture, effective } = await publishSelectedMinor();
    await completePreparation(database, effective);
    const request = readFor(fixture);
    const trace: ObservedSql[] = [];
    const observer = observeSql(app.get(DataSource), (entry) => {
      trace.push(entry);
    });
    const cmb = observeCmb();
    try {
      await expect(port.resolve({ ...request, actorId: randomUUID() })).resolves.toStrictEqual({
        kind: 'DENIED',
        denial: 'TARGET_HIDDEN',
      });
      await expect(
        port.resolve({ ...request, stableLessonId: randomUUID() }),
      ).resolves.toStrictEqual({
        kind: 'DENIED',
        denial: 'MEMBERSHIP_DENIED',
      });
      await database.source.transaction((manager) =>
        restrictLearningCourse(manager, effective, [fixture.lesson.id]),
      );
      await expect(port.resolve(request)).resolves.toStrictEqual({
        kind: 'DENIED',
        denial: 'RESTRICTION_DENIED',
      });
      expect(trace.some(({ sql }) => sql.includes(EXACT_READ_MARKER))).toBe(false);
      expect(cmb.factory).not.toHaveBeenCalled();
    } finally {
      observer.mockRestore();
      cmb.factory.mockRestore();
    }
  });

  it('rechecks the owned enrollment after waiting for its concurrent revocation', async () => {
    const { fixture, effective } = await publishSelectedMinor();
    await completePreparation(database, effective);
    const before = await preparationRows(database, effective);
    const enrollment = `${database.schema}.learning_enrollments`;
    const revoker = database.source.createQueryRunner();
    let enrollmentWaiterPid: number | undefined;
    const consumerSql = observeSql(
      app.get(DataSource),
      () => undefined,
      async ({ runner, sql, args }) => {
        if (
          ENROLLMENT_LOCK.test(sql) &&
          args.includes(fixture.actorId) &&
          args.includes(fixture.target)
        ) {
          enrollmentWaiterPid = await backendPid(runner);
        }
      },
    );
    const readiness = jest.spyOn(TypeOrmCatalogSelectedMinorReadinessFactory, 'withManager');
    const cmb = observeCmb();
    let resolving: Promise<ResolveLearningMediaAccessResult> | undefined;
    try {
      await revoker.startTransaction();
      const pid = await backendPid(revoker);
      await revoker.manager.query(
        `SELECT enrollment_id FROM ${enrollment} WHERE enrollment_id = $1 FOR UPDATE`,
        [fixture.target],
      );
      resolving = port.resolve(readFor(fixture));
      // pg_stat_activity can truncate the projection before FOR UPDATE. Tie the full query to its PID.
      const waitingPid = await expectDatabaseBlock(database.source, null, pid, /^select/u);
      expect(waitingPid).toBe(enrollmentWaiterPid);
      expect(readiness).not.toHaveBeenCalled();
      await revoker.manager.query(
        `UPDATE ${enrollment} SET status = 'REVOKED', revoked_at = clock_timestamp(),
           revocation_source_order_id = captured_order_id, revocation_source_event_id = $2
         WHERE enrollment_id = $1`,
        [fixture.target, randomUUID()],
      );
      await revoker.commitTransaction();
      await expect(resolving).resolves.toStrictEqual({ kind: 'DENIED', denial: 'TARGET_HIDDEN' });
      expect(readiness).not.toHaveBeenCalled();
      expect(cmb.factory).not.toHaveBeenCalled();
      await expect(preparationRows(database, effective)).resolves.toStrictEqual(before);
      await expect(
        database.source.query(`SELECT status FROM ${enrollment} WHERE enrollment_id = $1`, [
          fixture.target,
        ]),
      ).resolves.toStrictEqual([{ status: 'REVOKED' }]);
    } finally {
      await releaseLearningRunner(revoker);
      await Promise.allSettled([resolving]);
      readiness.mockRestore();
      cmb.factory.mockRestore();
      consumerSql.mockRestore();
    }
  });

  it('the real exact Catalog facade accepts selected historical lineage and rejects wrong lineage or membership', async () => {
    const { fixture, effective } = await publishSelectedMinor();
    await completePreparation(database, effective);
    const nonMinor = await publishLaterFixture(
      database.source,
      effective,
      'ADDITIVE',
      fixture.course.lessons,
    );
    const foreign = await publishSelectedMinor();
    const exact = {
      acquiredCourseRevisionId: fixture.course.revisionId,
      effectiveCourseRevisionId: effective.revisionId,
      stableLessonId: fixture.lesson.id,
    };
    await database.source.transaction(async (manager) => {
      await new TypeOrmCatalogCourseRepository(manager).lockById(fixture.course.id);
      const readiness = TypeOrmCatalogSelectedMinorReadinessFactory.withManager(manager);
      await expect(readiness.resolve(exact)).resolves.toMatchObject({ kind: 'READY' });
      for (const bad of [
        { acquiredCourseRevisionId: foreign.fixture.course.revisionId },
        { acquiredCourseRevisionId: effective.revisionId },
        { acquiredCourseRevisionId: nonMinor.revisionId },
        { effectiveCourseRevisionId: nonMinor.revisionId },
        { effectiveCourseRevisionId: foreign.effective.revisionId },
        { effectiveCourseRevisionId: randomUUID() },
        { stableLessonId: randomUUID() },
      ]) {
        await expect(readiness.resolve({ ...exact, ...bad })).rejects.toBeInstanceOf(
          CatalogMediaBindingInvariantError,
        );
      }
    });
  });

  it('reads the exact mixed MINOR made durable by real P7 preparation without an acquisition of E', async () => {
    const { fixture, effective, contentRef } = await publishSelectedMinor();
    const before = await preparationRows(database, effective);
    expect(before).toStrictEqual(UNPREPARED);
    const discovered = await completePreparation(database, effective);
    const prepared = await preparationRows(database, effective);
    expect(prepared).toMatchObject({
      receipts: [
        {
          state: 'COMPLETE',
          publication_history_id: discovered.publicationHistoryId,
          abi_version: 'CMB-P7-PREP/v1',
          facts_digest: expect.stringMatching(/^[a-f0-9]{64}$/u),
          membership_count: 2,
          binding_count: 1,
          absence_count: 1,
        },
      ],
      seals: [{ membership_count: 2, binding_count: 1, absence_count: 1 }],
      bindings: [
        {
          stable_lesson_id: fixture.lesson.id,
          content_provenance_id: fixture.lesson.provenance,
          content_ref: contentRef,
          content_kind: 'TEXT',
          lesson_content_version: '0',
        },
      ],
      enrollments: [],
      directFree: [],
      paidItems: [],
    });
    const read = observeCmb();
    try {
      const result = await port.resolve(readFor(fixture));
      const absent = await port.resolve(readFor(fixture, fixture.neighborId));
      await expect(preparationRows(database, effective)).resolves.toStrictEqual(prepared);
      expect(result).toStrictEqual({
        kind: 'AUTHORIZED',
        context: {
          enrollmentTarget: fixture.target,
          courseId: fixture.course.id,
          acquiredCourseRevisionId: fixture.course.revisionId,
          authorizedContentRevisionId: effective.revisionId,
          stableLessonId: fixture.lesson.id,
          contentRef,
          lessonContentVersion: 0,
          contentKind: 'TEXT',
        },
      });
      expect(absent).toStrictEqual({ kind: 'DENIED', denial: 'BINDING_ABSENT' });
      expect(read.factory).toHaveBeenCalledTimes(2);
      expect(read.calls.map(({ key }) => key)).toStrictEqual([
        { catalogSnapshotId: effective.revisionId, stableLessonId: fixture.lesson.id },
        { catalogSnapshotId: effective.revisionId, stableLessonId: fixture.neighborId },
      ]);
      expect(read.calls.map(({ result: actual }) => actual.kind)).toStrictEqual([
        'FOUND',
        'ABSENT',
      ]);
    } finally {
      read.factory.mockRestore();
    }
  });

  it('a concurrent mounted read follows the producer Course lock and sees only committed preparation', async () => {
    const { fixture, effective, contentRef } = await publishSelectedMinor();
    const { due, producer } = await startPreparation(database, effective);
    const pending = await preparationRows(database, effective);
    expect(pending).toMatchObject({ ...UNPREPARED, receipts: [{ state: 'PENDING' }] });
    const earlier = await port.resolve(readFor(fixture));
    const learningBefore = await learningRows(database);
    const latch = testLatch();
    let producerPid: number | undefined;
    const producerSql = observeSql(database.source, async ({ runner, sql, args }) => {
      if (
        sql.includes(`update ${database.schema.replaceAll('"', '')}.${RECEIPTS}`) &&
        args.includes(effective.revisionId) &&
        sql.includes("'complete'")
      ) {
        producerPid = await backendPid(runner);
        await latch.pause();
      }
    });
    const consumerTrace: ObservedSql[] = [];
    const consumerSql = observeSql(app.get(DataSource), (entry) => {
      consumerTrace.push(entry);
    });
    const actualReadiness = TypeOrmCatalogSelectedMinorReadinessFactory.withManager.bind(
      TypeOrmCatalogSelectedMinorReadinessFactory,
    );
    let readinessManager: EntityManager | undefined;
    let readinessPid: number | undefined;
    const readinessRequests: LearningSelectedMinorReadinessBranchInput[] = [];
    const readiness = jest
      .spyOn(TypeOrmCatalogSelectedMinorReadinessFactory, 'withManager')
      .mockImplementation((manager) => {
        const real = actualReadiness(manager);
        return {
          resolve: async (request) => {
            const runner = manager.queryRunner;
            if (runner === undefined)
              throw new Error('Expected the active Learning caller runner.');
            readinessManager = manager;
            readinessRequests.push(request);
            readinessPid = await backendPid(runner);
            return real.resolve(request);
          },
        };
      });
    const cmb = observeCmb();
    const preparing = producer.attempt(due);
    let resolving: Promise<ResolveLearningMediaAccessResult> | undefined;
    try {
      await awaitTestLatch(latch, preparing);
      if (producerPid === undefined) throw new Error('Expected the real producer PostgreSQL PID.');
      await expect(preparationRows(database, effective)).resolves.toStrictEqual(pending);
      resolving = port.resolve(readFor(fixture));
      const waitingPid = await expectDatabaseBlock(database.source, null, producerPid, COURSE_LOCK);
      expect(waitingPid).not.toBe(producerPid);
      expect(cmb.factory).not.toHaveBeenCalled();
      latch.release();
      await expect(preparing).resolves.toStrictEqual({ kind: 'COMPLETE' });
      const result = await resolving;
      const completed = await preparationRows(database, effective);
      expect(completed).toMatchObject({
        receipts: [{ state: 'COMPLETE' }],
        seals: [{ membership_count: 2, binding_count: 1, absence_count: 1 }],
        bindings: [{ stable_lesson_id: fixture.lesson.id, content_ref: contentRef }],
        enrollments: [],
        directFree: [],
        paidItems: [],
      });
      await expect(learningRows(database)).resolves.toStrictEqual(learningBefore);
      expect(earlier).toStrictEqual({ kind: 'DENIED', denial: 'BINDING_NOT_READY' });
      expect(result).toMatchObject({
        kind: 'AUTHORIZED',
        context: { authorizedContentRevisionId: effective.revisionId, contentRef },
      });
      expect(cmb.calls).toHaveLength(1);
      const [call] = cmb.calls;
      if (call === undefined) throw new Error('Expected one real CMB read.');
      expect(call.key).toStrictEqual({
        catalogSnapshotId: effective.revisionId,
        stableLessonId: fixture.lesson.id,
      });
      expect(readinessManager).toBe(call.manager);
      expect(readinessPid).toBe(waitingPid);
      expect(readinessRequests).toStrictEqual([
        {
          acquiredCourseRevisionId: fixture.course.revisionId,
          effectiveCourseRevisionId: effective.revisionId,
          stableLessonId: fixture.lesson.id,
        },
      ]);
      const inCaller = consumerTrace.filter(({ runner }) => runner === call.manager.queryRunner);
      const course = inCaller.findIndex(({ sql }) => COURSE_LOCK.test(sql));
      const enrollment = inCaller.findIndex(
        ({ sql, args }) =>
          ENROLLMENT_LOCK.test(sql) &&
          args.includes(fixture.actorId) &&
          args.includes(fixture.target),
      );
      const receipt = inCaller.findIndex(
        ({ sql, args }) => sql.includes(EXACT_READ_MARKER) && args.includes(effective.revisionId),
      );
      expect(consumerTrace.filter(({ sql }) => /^start transaction/u.test(sql))).toHaveLength(1);
      expect(course).toBeGreaterThanOrEqual(0);
      expect(enrollment).toBeGreaterThan(course);
      expect(receipt).toBeGreaterThan(enrollment);
      expect(inCaller[receipt]?.args).toStrictEqual([effective.revisionId, fixture.lesson.id]);
      expect(
        inCaller
          .slice(enrollment + 1)
          .map(({ sql }) => sql)
          .join('\n'),
      ).not.toMatch(
        /current_published_revision_id|count\(\*\)|^\s*(?:update |insert into |delete from )/mu,
      );
      expect(inCaller.at(-1)?.sql).toBe('commit');
    } finally {
      latch.release();
      await Promise.allSettled([preparing, resolving]);
      cmb.factory.mockRestore();
      readiness.mockRestore();
      consumerSql.mockRestore();
      producerSql.mockRestore();
    }
  });

  it('a PostgreSQL receipt read fault rolls back the caller and never reaches CMB', async () => {
    const { fixture, effective } = await publishSelectedMinor();
    await completePreparation(database, effective);
    const before = await preparationRows(database, effective);
    const sentinel = randomUUID();
    const sql: ObservedSql[] = [];
    let faultRunner: QueryRunner | undefined;
    let faultSqlState: unknown;
    const trace = observeSql(
      app.get(DataSource),
      (entry) => {
        sql.push(entry);
      },
      async ({ runner, sql: query, args }) => {
        if (!query.includes(EXACT_READ_MARKER) || !args.includes(effective.revisionId)) return;
        faultRunner = runner;
        await putRollbackSentinel(runner.manager, sentinel);
        try {
          await runner.manager.query('SELECT $1::uuid', ['p7-test-invalid-uuid']);
        } catch (error) {
          if (error instanceof QueryFailedError && 'code' in error.driverError) {
            faultSqlState = error.driverError.code;
          }
          throw error;
        }
      },
    );
    const cmb = observeCmb();
    try {
      await expect(port.resolve(readFor(fixture))).resolves.toStrictEqual({ kind: 'UNAVAILABLE' });
      expect(cmb.factory).not.toHaveBeenCalled();
      await expectRollback(sentinel);
      await expect(preparationRows(database, effective)).resolves.toStrictEqual(before);
      expect(faultRunner).toBeDefined();
      expect(faultSqlState).toBe('22P02');
      expect(sql.filter(({ runner }) => runner === faultRunner).at(-1)?.sql).toBe('rollback');
    } finally {
      cmb.factory.mockRestore();
      trace.mockRestore();
    }
  });

  it.each([
    'VERSION_MISMATCH',
    'FAULT',
    'UNSUPPORTED',
    'CONTRADICTORY_ABSENCE',
    'FOUND_WRONG_CONTENT_REF',
    'FOUND_WRONG_LESSON_CONTENT_VERSION',
    'FOUND_WRONG_CONTENT_KIND',
  ] as const)(
    'after READY, %s rolls back the caller with exactly one real CMB read',
    async (failure) => {
      const { fixture, effective, contentRef } = await publishSelectedMinor();
      await completePreparation(database, effective);
      const before = await preparationRows(database, effective);
      const sentinel = randomUUID();
      let inserted: readonly RollbackSentinelRow[] = [];
      const expectedFound = {
        kind: 'FOUND',
        contentRef,
        lessonContentVersion: 0,
        contentKind: 'TEXT',
      } as const;
      const injectedFault = new Error('p7-test-private-cmb-fault');
      const injectedResults = {
        UNSUPPORTED: { kind: 'p7-test-invalid-kind' } as never,
        CONTRADICTORY_ABSENCE: { kind: 'ABSENT' },
        FOUND_WRONG_CONTENT_REF: { ...expectedFound, contentRef: 'p7-test-wrong-content-ref' },
        FOUND_WRONG_LESSON_CONTENT_VERSION: { ...expectedFound, lessonContentVersion: 1 },
        FOUND_WRONG_CONTENT_KIND: { ...expectedFound, contentKind: 'VIDEO' },
      } as const;
      const interpose = jest.fn(
        (result: CatalogMediaBindingReadResult): CatalogMediaBindingReadResult => {
          if (failure === 'FAULT') throw injectedFault;
          return failure === 'VERSION_MISMATCH' ? result : injectedResults[failure];
        },
      );
      const sql: ObservedSql[] = [];
      const trace = observeSql(app.get(DataSource), (entry) => {
        sql.push(entry);
      });
      const cmb = observeCmb(
        async ({ manager, result }) => {
          inserted = await putRollbackSentinel(manager, sentinel);
          return interpose(result);
        },
        (key) =>
          failure === 'VERSION_MISMATCH' ? { ...key, expectedLessonContentVersion: 129 } : key,
      );
      try {
        await expect(port.resolve(readFor(fixture))).resolves.toStrictEqual({
          kind: 'UNAVAILABLE',
        });
        expect(inserted).toStrictEqual([{ id: sentinel }]);
        expect(cmb.factory).toHaveBeenCalledTimes(1);
        expect(cmb.calls).toHaveLength(1);
        const [call] = cmb.calls;
        if (call === undefined) throw new Error('Expected one real CMB read.');
        expect(call.key).toStrictEqual({
          catalogSnapshotId: effective.revisionId,
          stableLessonId: fixture.lesson.id,
        });
        expect(call.result).toStrictEqual(
          failure === 'VERSION_MISMATCH' ? { kind: 'VERSION_MISMATCH' } : expectedFound,
        );
        expect(interpose.mock.calls).toStrictEqual([[call.result]]);
        if (failure === 'FAULT') {
          expect(interpose.mock.results).toStrictEqual([{ type: 'throw', value: injectedFault }]);
        } else {
          expect(interpose.mock.results).toStrictEqual([
            {
              type: 'return',
              value:
                failure === 'VERSION_MISMATCH'
                  ? { kind: 'VERSION_MISMATCH' }
                  : injectedResults[failure],
            },
          ]);
        }
        expect(sql.filter(({ runner }) => runner === call.manager.queryRunner).at(-1)?.sql).toBe(
          'rollback',
        );
        await expectRollback(sentinel);
        await expect(preparationRows(database, effective)).resolves.toStrictEqual(before);
      } finally {
        cmb.factory.mockRestore();
        trace.mockRestore();
      }
    },
  );

  async function expectPreCmbUnavailable(
    target: Pick<SelectedMinorFixture, 'fixture' | 'effective'>,
    stableLessonId = target.fixture.lesson.id,
  ): Promise<void> {
    const { fixture, effective } = target;
    const before = await preparationRows(database, effective);
    const cmb = observeCmb();
    try {
      await expect(port.resolve(readFor(fixture, stableLessonId))).resolves.toStrictEqual({
        kind: 'UNAVAILABLE',
      });
      expect(cmb.factory).not.toHaveBeenCalled();
      await expect(preparationRows(database, effective)).resolves.toStrictEqual(before);
    } finally {
      cmb.factory.mockRestore();
    }
  }

  async function putRollbackSentinel(
    manager: EntityManager,
    sentinel: string,
  ): Promise<readonly RollbackSentinelRow[]> {
    return manager.query<readonly RollbackSentinelRow[]>(
      `INSERT INTO ${database.schema}.learning_test_media_effects (id) VALUES ($1) RETURNING id`,
      [sentinel],
    );
  }

  async function expectRollback(sentinel: string): Promise<void> {
    await expect(
      database.source.query(
        `SELECT id FROM ${database.schema}.learning_test_media_effects WHERE id = $1`,
        [sentinel],
      ),
    ).resolves.toStrictEqual([]);
  }

  async function publishSelectedMinor(): Promise<SelectedMinorFixture> {
    const fixture = await makeFixture();
    const effective = await publishLaterFixture(
      database.source,
      fixture.course,
      'MINOR',
      fixture.course.lessons,
    );
    const media = {
      ...newBindingLesson('TEXT'),
      stableLessonId: fixture.lesson.id,
      contentProvenanceId: fixture.lesson.provenance ?? null,
    };
    await insertMediaAssociation(
      database,
      {
        courseId: effective.id,
        ownerId: effective.ownerId,
        catalogSnapshotId: effective.revisionId,
        lesson: media,
      },
      media,
    );
    return { fixture, effective, contentRef: media.contentRef };
  }

  async function makeFixture(): Promise<MediaFixture> {
    const lesson = {
      id: randomUUID(),
      title: 'Bound',
      order: 0,
      provenance: `private-${randomUUID()}`,
    };
    const neighborId = randomUUID();
    const course = await publishInitialFixture(database.source, [
      lesson,
      { id: neighborId, title: 'No binding', order: 1 },
    ]);
    const actorId = await insertIdentity(database.source.manager, database.schema);
    const target = await enroll(actorId, course);
    return { course, lesson, neighborId, actorId, target };
  }

  async function enroll(actorId: string, course: FixtureCourse): Promise<string> {
    const input = captureFor(actorId, course);
    const result = await database.source.transaction((manager) =>
      LearningCapturedAcquisitionScopeFactory.withManager({
        manager,
      }).scope.grantCapturedAcquisition.grantCapturedAcquisition(input),
    );
    expect(result.outcome).toBe('CREATED');
    return result.enrollmentId;
  }

  async function putBinding(
    manager: EntityManager,
    course: FixtureCourse,
    lesson: FixtureLesson,
    ref: string,
  ): Promise<void> {
    await manager.query(
      `INSERT INTO ${database.schema}.catalog_media_bindings
       (catalog_snapshot_id, stable_lesson_id, content_provenance_id, content_ref, lesson_content_version, content_kind)
       VALUES ($1, $2, $3, $4, 0, 'TEXT')`,
      [course.revisionId, lesson.id, lesson.provenance, ref],
    );
    await manager.query(
      `INSERT INTO ${database.schema}.catalog_media_binding_seals
       (catalog_snapshot_id, membership_count, binding_count, absence_count) VALUES ($1, 2, 1, 1)`,
      [course.revisionId],
    );
  }
});

interface RollbackSentinelRow {
  readonly id: string;
}

interface SelectedMinorFixture {
  readonly fixture: MediaFixture;
  readonly effective: FixtureCourse;
  readonly contentRef: string;
}

function readFor(
  fixture: MediaFixture,
  stableLessonId = fixture.lesson.id,
): ResolveLearningMediaAccessInput {
  return { actorId: fixture.actorId, enrollmentTarget: fixture.target, stableLessonId };
}

interface LearningRows {
  readonly enrollments: readonly unknown[];
  readonly progress: readonly unknown[];
}

async function learningRows(database: LearningDatabase): Promise<LearningRows> {
  const { schema, source } = database;
  const enrollments: readonly unknown[] = await source.query(
    `SELECT * FROM ${schema}.learning_enrollments ORDER BY enrollment_id`,
  );
  const progress: readonly unknown[] = await source.query(
    `SELECT * FROM ${schema}.learning_lesson_progress
     ORDER BY learner_id, acquired_course_revision_id, stable_lesson_id`,
  );
  return { enrollments, progress };
}
