import { randomUUID } from 'node:crypto';

import { type INestApplication, Module } from '@nestjs/common';
import { DataSource, type EntityManager, type QueryRunner } from 'typeorm';

import type { ResolveCatalogMediaBindingInput } from '../../src/modules/catalog/application/contracts/catalog-media-binding.contracts';
import { TypeOrmCatalogLearningSnapshotFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-learning-snapshot.factory';
import { TypeOrmCatalogMediaBindingFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-media-binding.factory';
import { IdentityDatabaseModule } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database.module';
import type { LearningSelectedMinorReadinessBranchInput } from '../../src/modules/learning/application/contracts/learning-media-access.contracts';
import {
  LEARNING_MEDIA_ACCESS_PORT,
  type LearningMediaAccessPort,
} from '../../src/modules/learning/application/interfaces/learning-media-access.port';
import { LearningCapturedAcquisitionScopeFactory } from '../../src/modules/learning/infrastructure/persistence/learning-captured-acquisition-scope.factory';
import { LearningMediaAccessInfrastructureModule } from '../../src/modules/learning/infrastructure/persistence/learning-media-access-infrastructure.module';
import { LearningSelectedMinorReadinessBranchFactory } from '../../src/modules/learning/infrastructure/persistence/learning-selected-minor-readiness-branch.factory';
import { backendPid } from '../fixtures/catalog-publication-lock.fixture';
import {
  afterRunnerQuery,
  captureFor,
  type FixtureCourse,
  type FixtureLesson,
  insertIdentity,
  type LearningDatabase,
  publishInitialFixture,
  publishLaterFixture,
  restrictLearningCourse,
  startLearningApplication,
  startLearningDatabase,
} from './learning.fixture';

const ENROLLMENT_LOCK = /learning_enrollments[\s\S]*for update/u;
const COURSE_LOCK = /catalog_courses[\s\S]*for update/u;

interface ObservedSql {
  readonly runner: QueryRunner;
  readonly sql: string;
  readonly args: readonly unknown[];
}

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
    const cmb = jest.spyOn(TypeOrmCatalogMediaBindingFactory, 'createMediaReadExport');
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
      expect(cmb).toHaveBeenCalledTimes(2);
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
      expect(cmb).toHaveBeenCalledTimes(2);
    } finally {
      cmb.mockRestore();
      branch.mockRestore();
    }
  });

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
