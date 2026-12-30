import { randomUUID } from 'node:crypto';

import request, { type Response } from 'supertest';
import type { DataSource } from 'typeorm';

import { AppModule } from '../../src/app.module';
import { configureApplication } from '../../src/main';
import { TypeOrmCatalogPublicVisibilityRepository } from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-catalog-authoring.repository';
import type {
  MyLearningItem,
  MyLearningPage,
} from '../../src/modules/learning/application/contracts/my-learning.contracts';
import {
  REVOKE_ACQUISITION_ACCESS_PORT,
  type RevokeAcquisitionAccessPort,
} from '../../src/modules/learning/application/contracts/revoke-acquisition.contracts';
import { MyLearningService } from '../../src/modules/learning/application/services/my-learning.service';
import { LearningCapturedAcquisitionScopeFactory } from '../../src/modules/learning/infrastructure/persistence/learning-captured-acquisition-scope.factory';
import { TypeOrmLearningTransactionAdapter } from '../../src/modules/learning/infrastructure/persistence/typeorm-learning-transaction.adapter';
import { startWriterTransaction } from '../fixtures/catalog-publication-lock.fixture';
import { acquireDirectFree, publishDirectFreeCourse } from './learning-direct-free.fixture';
import {
  authenticateLearningActor,
  awaitTestLatch,
  beforeRunnerQuery,
  captureFor,
  expectDatabaseBlock,
  insertIdentity,
  restrictLearningCourse,
  publishInitialFixture,
  publishLaterFixture,
  startLearningApplication,
  startLearningDatabase,
  testLatch,
  withIdentity,
  type FixtureCapture,
  type FixtureCourse,
  type LearningActor,
  type LearningDatabase,
} from './learning.fixture';

const ACTIVE_UPDATED = '2026-02-01T00:00:03.000Z';
const ARCHIVED_UPDATED = '2026-02-01T00:00:02.000Z';
const REVOKED_UPDATED = '2026-02-01T00:00:01.000Z';
const ARCHIVED_AT = '2026-03-01T00:00:00.123Z';

describe('My Learning list on PostgreSQL', () => {
  let database: LearningDatabase;

  beforeAll(async () => {
    database = await startLearningDatabase();
    await expect(database.source.query('SHOW server_version_num')).resolves.toEqual([
      { server_version_num: '180004' },
    ]);
  });

  afterAll(async () => {
    await database?.close();
  });

  it('reduces SQL work per additional active row while retaining owned page results and locks', async () => {
    const { source, schema } = database;
    const actor = await insertIdentity(source.manager, schema);
    const expected: MyLearningItem[] = [];
    for (const timestamp of [
      '2026-01-01T00:00:01.000Z',
      '2026-01-01T00:00:02.000Z',
      '2026-01-01T00:00:03.000Z',
    ]) {
      const course = await publishInitialFixture(source, []);
      const enrollmentTarget = await grant(source, captureFor(actor, course));
      await source.query(
        `UPDATE ${schema}.learning_enrollments SET updated_at = $2 WHERE enrollment_id = $1`,
        [enrollmentTarget, timestamp],
      );
      expected.unshift({
        enrollmentTarget,
        courseId: course.id,
        acquiredCourseRevisionId: course.revisionId,
        authorizedContentRevisionId: course.revisionId,
        accessState: 'AVAILABLE',
        restrictionNotice: null,
        updatedAt: timestamp,
      });
    }

    const service = new MyLearningService(new TypeOrmLearningTransactionAdapter(source));
    const narrow = await traceList(source, service, actor, 1);
    const broad = await traceList(source, service, actor, 3);
    expect(narrow.page).toEqual({ items: expected.slice(0, 1), totalItems: 3 });
    expect(broad.page).toEqual({ items: expected, totalItems: 3 });
    expectListLocks(narrow.statements, expected.slice(0, 1), actor);
    expectListLocks(broad.statements, expected, actor);
    expect(broad.statements.length).toBeLessThan(narrow.statements.length + 22);
  });

  it('keeps distinct owned revisions, restriction membership and organization pages for the same Course', async () => {
    const { source, schema } = database;
    const app = await startLearningApplication(source, AppModule, configureApplication);
    try {
      const actor = await authenticateLearningActor(app, source);
      const foreign = await authenticateLearningActor(app, source);
      const shared = { id: randomUUID(), title: 'Original lesson', order: 0 };
      const added = { id: randomUUID(), title: 'Later stable lesson', order: 1 };
      const initial = await publishInitialFixture(source, [shared]);
      const initialMinor = await publishLaterFixture(source, initial, 'MINOR', [shared]);
      const additive = await publishLaterFixture(source, initialMinor, 'ADDITIVE', [shared, added]);
      const additiveMinor = await publishLaterFixture(source, additive, 'MINOR', [shared, added]);
      const substantial = await publishLaterFixture(source, additiveMinor, 'SUBSTANTIAL', [
        shared,
        added,
      ]);
      const current = await publishLaterFixture(source, substantial, 'MINOR', [shared, added]);
      const initialTarget = await grant(source, captureFor(actor.id, initial));
      const additiveTarget = await grant(source, captureFor(actor.id, additive));
      const substantialTarget = await grant(source, captureFor(actor.id, substantial));
      const revokedCapture = captureFor(actor.id, substantial);
      const revokedTarget = await grant(source, revokedCapture);
      const foreignTarget = await grant(source, captureFor(foreign.id, additive));
      const revoke = app.get<RevokeAcquisitionAccessPort>(REVOKE_ACQUISITION_ACCESS_PORT);
      await expect(
        revoke.revokeAcquisitionAccess({
          acquisitionId: revokedCapture.acquisitionId,
          revokedAt: '2026-12-12T00:01:00.456Z',
          sourceOrderId: revokedCapture.capturedOrderId,
          sourceEventId: randomUUID(),
        }),
      ).resolves.toEqual({ enrollmentId: revokedTarget, outcome: 'REVOKED' });
      const enrollments = `${schema}.learning_enrollments`;
      await source.query(
        `UPDATE ${enrollments} SET updated_at = $2 WHERE enrollment_id = ANY($1::uuid[])`,
        [[initialTarget, additiveTarget, foreignTarget], ACTIVE_UPDATED],
      );
      await source.query(
        `UPDATE ${enrollments}
         SET updated_at = CASE WHEN enrollment_id = $1::uuid THEN $3::timestamptz ELSE $4::timestamptz END,
             archived_at = $5, organization_version = 1
         WHERE enrollment_id IN ($1::uuid, $2::uuid)`,
        [
          ...[substantialTarget, revokedTarget].sort(),
          ARCHIVED_UPDATED,
          REVOKED_UPDATED,
          ARCHIVED_AT,
        ],
      );
      await source.transaction((manager) => restrictLearningCourse(manager, current, [added.id]));

      const substantialIsNewer = substantialTarget < revokedTarget;
      const initialItem = historyItem(
        initialTarget,
        initial,
        initialMinor.revisionId,
        ACTIVE_UPDATED,
      );
      const additiveItem = {
        ...historyItem(additiveTarget, additive, additiveMinor.revisionId, ACTIVE_UPDATED),
        accessState: 'RESTRICTED',
      } as const;
      const substantialItem = {
        ...historyItem(
          substantialTarget,
          substantial,
          current.revisionId,
          substantialIsNewer ? ARCHIVED_UPDATED : REVOKED_UPDATED,
        ),
        accessState: 'RESTRICTED',
      } as const;
      const revokedItem = {
        ...historyItem(
          revokedTarget,
          substantial,
          substantial.revisionId,
          substantialIsNewer ? REVOKED_UPDATED : ARCHIVED_UPDATED,
        ),
        accessState: 'REVOKED',
      } as const;
      const active = orderTiedTargets([initialItem, additiveItem]);
      const archived = orderTiedTargets([substantialItem, revokedItem]);
      const legacyArchived = substantialIsNewer
        ? [substantialItem, revokedItem]
        : [revokedItem, substantialItem];
      const client = request(app.getHttpServer());
      const read = async (learner: LearningActor, query: string): Promise<Response> =>
        withIdentity(client.get(`/api/v1/learning?${query}`), learner)
          .expect('Cache-Control', 'no-store')
          .expect(200);

      const legacy = await read(actor, 'page=1&limit=2');
      expect(legacy.body.data).toEqual(active);
      expect(legacy.body.meta).toEqual({
        currentPage: 1,
        itemsPerPage: 2,
        totalItems: 4,
        totalPages: 2,
      });
      expect(legacy.body.links.next).toBe('/api/v1/learning?page=2&limit=2');
      expect((await read(actor, 'page=2&limit=2')).body.data).toEqual(legacyArchived);
      for (const page of [1, 2]) {
        const activePage = await read(actor, `page=${page}&limit=1&organizationState=ACTIVE`);
        const archivedPage = await read(actor, `page=${page}&limit=1&organizationState=ARCHIVED`);
        expect(activePage.body.data).toEqual([
          {
            ...active[page - 1],
            organizationState: 'ACTIVE',
            archivedAt: null,
            organizationVersion: '0',
          },
        ]);
        expect(archivedPage.body.data).toEqual([
          {
            ...archived[page - 1],
            organizationState: 'ARCHIVED',
            archivedAt: ARCHIVED_AT,
            organizationVersion: '1',
          },
        ]);
        for (const result of [activePage, archivedPage]) {
          expect(result.body.meta).toEqual({
            currentPage: page,
            itemsPerPage: 1,
            totalItems: 2,
            totalPages: 2,
          });
        }
        expect(activePage.body.links.current).toBe(
          `/api/v1/learning?page=${page}&limit=1&organizationState=ACTIVE`,
        );
        expect(archivedPage.body.links.current).toBe(
          `/api/v1/learning?page=${page}&limit=1&organizationState=ARCHIVED`,
        );
      }
      const outOfRange = await read(actor, 'page=3&limit=1&organizationState=ARCHIVED');
      expect(outOfRange.body.data).toEqual([]);
      expect(outOfRange.body.meta).toEqual({
        currentPage: 3,
        itemsPerPage: 1,
        totalItems: 2,
        totalPages: 2,
      });
      expect(outOfRange.body.links.previous).toBe(
        '/api/v1/learning?page=2&limit=1&organizationState=ARCHIVED',
      );
      expect(outOfRange.body.links).not.toHaveProperty('next');
      const foreignEmpty = await read(foreign, 'page=1&limit=1&organizationState=ARCHIVED');
      expect(foreignEmpty.body.data).toEqual([]);
      expect(foreignEmpty.body.meta).toEqual({
        currentPage: 1,
        itemsPerPage: 1,
        totalItems: 0,
        totalPages: 0,
      });
      const foreignActive = await read(foreign, 'page=1&limit=1&organizationState=ACTIVE');
      expect(foreignActive.body.data).toEqual([
        {
          ...additiveItem,
          enrollmentTarget: foreignTarget,
          organizationState: 'ACTIVE',
          archivedAt: null,
          organizationVersion: '0',
        },
      ]);
      expect(foreignActive.body.meta.totalItems).toBe(1);

      await expect(
        source.transaction((manager) =>
          new TypeOrmCatalogPublicVisibilityRepository(manager).change({
            action: 'RESTORE_RESTRICTION',
            actorId: current.ownerId,
            courseId: current.id,
            expectedCourseVersion: current.version + 1,
            restrictionReason: null,
            affectedStableLessonIds: [],
          }),
        ),
      ).resolves.toMatchObject({ kind: 'visibility_changed' });
      const restored = await read(actor, 'page=1&limit=4');
      expect(restored.body.data).toEqual([
        ...active.map((item) => ({ ...item, accessState: 'AVAILABLE' })),
        ...legacyArchived.map((item) =>
          item.accessState === 'REVOKED' ? item : { ...item, accessState: 'AVAILABLE' },
        ),
      ]);

      const freeCourse = await publishDirectFreeCourse(database);
      const acquiredFree = await acquireDirectFree(app, foreign, freeCourse.courseId).expect(201);
      const withFree = await read(foreign, 'page=1&limit=2&organizationState=ACTIVE');
      expect(withFree.body.meta.totalItems).toBe(2);
      expect(withFree.body.data).toContainEqual({
        enrollmentTarget: acquiredFree.body.data.enrollmentTarget,
        courseId: freeCourse.courseId,
        acquiredCourseRevisionId: freeCourse.revisionId,
        authorizedContentRevisionId: freeCourse.revisionId,
        accessState: 'AVAILABLE',
        restrictionNotice: null,
        organizationState: 'ACTIVE',
        archivedAt: null,
        organizationVersion: '0',
        updatedAt: expect.any(String),
      });
    } finally {
      await app.close();
      jest.restoreAllMocks();
    }
  });

  it.each([
    {
      heldRow: 'Course during a real restriction write',
      expectedLock: /catalog_courses\b[\s\S]*\bfor update\b/u,
      accessState: 'RESTRICTED',
      restrictionScope: 'WHOLE_COURSE',
    },
    {
      heldRow: 'initial publication listing',
      expectedLock: /catalog_course_public_listings\b[\s\S]*\bfor share\b/u,
      accessState: 'AVAILABLE',
      restrictionScope: 'NONE',
    },
  ])(
    'waits on the Catalog $heldRow and then projects the committed state',
    async ({ expectedLock, accessState, restrictionScope }) => {
      const { source, schema } = database;
      const actorId = await insertIdentity(source.manager, schema);
      const course = await publishInitialFixture(source, [
        { id: randomUUID(), title: 'Restricted lesson', order: 0 },
      ]);
      const enrollmentTarget = await grant(source, captureFor(actorId, course));
      const service = new MyLearningService(new TypeOrmLearningTransactionAdapter(source));
      const input = { actorId, page: 1, limit: 1 };
      await expect(service.list(input)).resolves.toMatchObject({
        totalItems: 1,
        items: [{ enrollmentTarget, accessState: 'AVAILABLE', restrictionNotice: null }],
      });
      const gate = testLatch();
      const writer = await startWriterTransaction(source, async (manager) => {
        if (restrictionScope === 'WHOLE_COURSE') {
          await restrictLearningCourse(manager, course);
        } else {
          await expect(
            manager.query(
              `SELECT course_id FROM ${schema}.catalog_course_public_listings
           WHERE course_id = $1 FOR UPDATE`,
              [course.id],
            ),
          ).resolves.toEqual([{ course_id: course.id }]);
        }
        await gate.pause();
      });
      void writer.promise.catch(() => undefined);
      let listed: Promise<MyLearningPage> | undefined;
      try {
        await awaitTestLatch(gate, writer.promise);
        listed = service.list(input);
        void listed.catch(() => undefined);
        const readerPid = await expectDatabaseBlock(source, null, writer.pid, expectedLock);
        expect(readerPid).not.toBe(writer.pid);
        gate.release();
        await writer.promise;
        await expect(listed).resolves.toEqual({
          totalItems: 1,
          items: [
            {
              enrollmentTarget,
              courseId: course.id,
              acquiredCourseRevisionId: course.revisionId,
              authorizedContentRevisionId: course.revisionId,
              accessState,
              restrictionNotice: null,
              updatedAt: expect.any(String),
            },
          ],
        });
        await expect(
          source.query(
            `SELECT status, revoked_at, acquired_course_revision_id
           FROM ${schema}.learning_enrollments WHERE enrollment_id = $1 AND learner_id = $2`,
            [enrollmentTarget, actorId],
          ),
        ).resolves.toEqual([
          {
            status: 'ACTIVE',
            revoked_at: null,
            acquired_course_revision_id: course.revisionId,
          },
        ]);
        await expect(
          source.query(
            `SELECT restriction_scope FROM ${schema}.catalog_course_public_visibility_states WHERE course_id = $1`,
            [course.id],
          ),
        ).resolves.toEqual([{ restriction_scope: restrictionScope }]);
      } finally {
        gate.release();
        await Promise.allSettled([writer.promise, listed]);
      }
    },
  );
});

function historyItem(
  enrollmentTarget: string,
  acquired: FixtureCourse,
  authorizedContentRevisionId: string,
  updatedAt: string,
): MyLearningItem {
  return {
    enrollmentTarget,
    courseId: acquired.id,
    acquiredCourseRevisionId: acquired.revisionId,
    authorizedContentRevisionId,
    accessState: 'AVAILABLE',
    restrictionNotice: null,
    updatedAt,
  };
}

function orderTiedTargets(items: readonly MyLearningItem[]): readonly MyLearningItem[] {
  return items.toSorted((left, right) =>
    right.enrollmentTarget.localeCompare(left.enrollmentTarget),
  );
}

interface LockedListTarget {
  readonly courseId: string;
  readonly enrollmentTarget: string;
}

interface ListStatement {
  readonly sql: string;
  readonly parameters: readonly unknown[];
}

function expectListLocks(
  statements: readonly ListStatement[],
  targets: readonly LockedListTarget[],
  actor: string,
): void {
  expect(statements[0]?.sql).toBe('start transaction');
  expect(statements.at(-1)?.sql).toBe('commit');
  for (const { courseId, enrollmentTarget } of targets) {
    const courseLock = statements.findIndex(
      ({ sql, parameters }) =>
        /catalog_courses\b[\s\S]*\bfor update\b/u.test(sql) && parameters.includes(courseId),
    );
    const visibilityLock = statements.findIndex(
      ({ sql, parameters }) =>
        /catalog_course_public_visibility_states\b[\s\S]*\bfor update\b/u.test(sql) &&
        parameters.includes(courseId),
    );
    const ownedLock = statements.findIndex(
      ({ sql, parameters }) =>
        /learning_enrollments\b[\s\S]*\bfor update\b/u.test(sql) &&
        parameters.includes(actor) &&
        parameters.includes(enrollmentTarget),
    );
    expect(courseLock).toBeGreaterThan(0);
    expect(visibilityLock).toBeGreaterThan(courseLock);
    expect(ownedLock).toBeGreaterThan(visibilityLock);
  }
}

interface TracedList {
  readonly page: MyLearningPage;
  readonly statements: readonly ListStatement[];
}

async function traceList(
  source: DataSource,
  service: MyLearningService,
  actorId: string,
  limit: number,
): Promise<TracedList> {
  const statements: ListStatement[] = [];
  const createRunner = source.createQueryRunner.bind(source);
  const spy = jest.spyOn(source, 'createQueryRunner').mockImplementation((mode) => {
    const runner = createRunner(mode);
    beforeRunnerQuery(runner, (sql, parameters) => {
      statements.push({ sql, parameters });
    });
    return runner;
  });
  try {
    const page = await service.list({ actorId, page: 1, limit });
    return { page, statements };
  } finally {
    spy.mockRestore();
  }
}

async function grant(source: DataSource, capture: FixtureCapture): Promise<string> {
  const grant = await source.transaction((manager) =>
    LearningCapturedAcquisitionScopeFactory.withManager({
      manager,
    }).scope.grantCapturedAcquisition.grantCapturedAcquisition(capture),
  );
  expect(grant.outcome).toBe('CREATED');
  return grant.enrollmentId;
}
