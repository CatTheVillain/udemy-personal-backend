import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';

import { DataSource, EntityManager, QueryRunner } from 'typeorm';

import { CatalogCommerceSnapshotUnavailableError } from '../../src/modules/catalog/application/contracts/catalog-commerce-snapshot.contracts';
import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import { TypeOrmCatalogAuthoringRepository } from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-catalog-authoring.repository';
import { TypeOrmCatalogPublicVisibilityRepository } from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-catalog-authoring.repository';
import { TypeOrmCatalogCommerceSnapshotFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-commerce-snapshot.factory';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  IsolatedPostgresPlan,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';

interface PublishedCourseFixture {
  readonly courseId: string;
  readonly moderatorId: string;
  readonly ownerId: string;
  readonly revisionId: string;
}

describe('Catalog Commerce snapshot manager scope', () => {
  let cleanup: (() => Promise<void>) | undefined;
  let plan: IsolatedPostgresPlan;
  let source: DataSource;

  beforeAll(async () => {
    plan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(randomBytes(32).toString('hex'), await loopbackPort()),
    );
    const run = await startIsolatedPostgres(plan);
    cleanup = (): Promise<void> => run.cleanup();
    await run.migrate({ createDataSource: createIdentityDataSource });
    source = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await source.initialize();
  });

  afterAll(async () => {
    try {
      if (source?.isInitialized) await source.destroy();
    } finally {
      await cleanup?.();
    }
  });

  it('returns the immutable published price from a real caller-manager Commerce snapshot port', async () => {
    const fixture = await publishCourse(source, plan.schemaName, 125, 'USD');
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await expect(persistedCommerceControls(runner, plan.schemaName, fixture)).resolves.toEqual([
        {
          courseId: fixture.courseId,
          currencyCode: 'USD',
          priceMinorUnits: '125',
          revisionId: fixture.revisionId,
        },
      ]);

      const result = await TypeOrmCatalogCommerceSnapshotFactory.withManager(
        runner.manager,
      ).snapshots.lockPurchasableSnapshots({
        actorId: randomUUID(),
        courseIds: [fixture.courseId],
      });

      expect(result).toEqual({
        kind: 'SUCCESS',
        snapshots: [
          {
            courseId: fixture.courseId,
            courseRevisionId: fixture.revisionId,
            currencyCode: 'USD',
            priceMinorUnits: 125,
          },
        ],
      });
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('returns the lower of two missing Course IDs even when the higher ID is supplied first', async () => {
    const runner = source.createQueryRunner();
    const lowerMissingCourseId = '00000000-0000-4000-8000-000000000001';
    const higherMissingCourseId = 'ffffffff-ffff-4fff-bfff-ffffffffffff';
    await runner.connect();
    await runner.startTransaction();
    try {
      await expect(
        TypeOrmCatalogCommerceSnapshotFactory.withManager(
          runner.manager,
        ).snapshots.lockPurchasableSnapshots({
          actorId: randomUUID(),
          courseIds: [higherMissingCourseId, lowerMissingCourseId],
        }),
      ).resolves.toEqual({
        kind: 'FAILURE',
        reason: 'COURSE_NOT_FOUND',
        courseId: lowerMissingCourseId,
      });
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('returns a later missing Course failure without retaining an earlier snapshot', async () => {
    const fixture = await publishCourse(source, plan.schemaName, 0, 'USD');
    const runner = source.createQueryRunner();
    const missingCourseId = 'ffffffff-ffff-4fff-bfff-ffffffffffff';
    await runner.connect();
    await runner.startTransaction();
    try {
      await expect(
        TypeOrmCatalogCommerceSnapshotFactory.withManager(
          runner.manager,
        ).snapshots.lockPurchasableSnapshots({
          actorId: randomUUID(),
          courseIds: [fixture.courseId, missingCourseId],
        }),
      ).resolves.toEqual({
        kind: 'FAILURE',
        reason: 'COURSE_NOT_FOUND',
        courseId: missingCourseId,
      });
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('returns all successful snapshots in canonical Course order', async () => {
    const first = await publishCourse(source, plan.schemaName, 25, 'USD');
    const second = await publishCourse(source, plan.schemaName, 75, 'USD');
    const ordered = [first, second].sort((left, right) =>
      left.courseId.localeCompare(right.courseId),
    );
    const [firstByCourse, secondByCourse] = ordered;
    if (firstByCourse === undefined || secondByCourse === undefined)
      throw new Error('Expected two Commerce fixtures.');
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await expect(
        TypeOrmCatalogCommerceSnapshotFactory.withManager(
          runner.manager,
        ).snapshots.lockPurchasableSnapshots({
          actorId: randomUUID(),
          courseIds: [secondByCourse.courseId, firstByCourse.courseId],
        }),
      ).resolves.toEqual({
        kind: 'SUCCESS',
        snapshots: [firstByCourse, secondByCourse].map((fixture) => ({
          courseId: fixture.courseId,
          courseRevisionId: fixture.revisionId,
          priceMinorUnits: fixture === first ? 25 : 75,
          currencyCode: 'USD',
        })),
      });
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('keeps a later-only affected stable lesson non-blocking after a MINOR rollback', async () => {
    const initial = await publishCourse(source, plan.schemaName, 125, 'USD');
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const initialStableLessonId = await selectedStableLessonId(
        runner,
        plan.schemaName,
        initial.revisionId,
      );
      const authoring = new TypeOrmCatalogAuthoringRepository(runner.manager);
      const requested = await authoring.requestLater({
        actorId: initial.ownerId,
        courseId: initial.courseId,
        basePublishedRevisionId: initial.revisionId,
        snapshot: {
          title: 'Commerce later immutable price',
          description: null,
          priceAmount: 275,
          priceCurrency: 'USD',
          lessons: [
            {
              title: 'Retained lesson',
              order: 0,
              contentProvenanceId: null,
              stableLessonId: initialStableLessonId,
            },
            {
              title: 'Later-only lesson',
              order: 1,
              contentProvenanceId: null,
              stableLessonId: undefined,
            },
          ],
        },
      });
      if (requested.kind !== 'requested')
        throw new Error('Expected later Commerce revision request.');
      const laterRevisionId = requested.revision.revisionId;
      const submitted = await authoring.submitLater({
        actorId: initial.ownerId,
        courseId: initial.courseId,
        revisionId: laterRevisionId,
      });
      if (submitted.kind !== 'submitted') throw new Error('Expected later Commerce submission.');
      const reviewed = await authoring.reviewLater({
        actorId: initial.moderatorId,
        courseId: initial.courseId,
        revisionId: laterRevisionId,
        decision: 'ACCEPT',
        resolvedClassification: 'MINOR',
        reason: null,
      });
      if (reviewed.kind !== 'reviewed') throw new Error('Expected accepted MINOR revision.');
      const published = await authoring.publishLater({
        actorId: initial.moderatorId,
        courseId: initial.courseId,
        revisionId: laterRevisionId,
        expectedCourseVersion: 1,
      });
      if (published.kind !== 'published') throw new Error('Expected later Commerce publication.');
      const laterOnlyStableLessonId = await otherStableLessonId(
        runner,
        plan.schemaName,
        laterRevisionId,
        initialStableLessonId,
      );
      const visibility = await new TypeOrmCatalogPublicVisibilityRepository(runner.manager).change({
        actorId: initial.ownerId,
        courseId: initial.courseId,
        action: 'RESTRICT_AFFECTED_LESSONS',
        expectedCourseVersion: 2,
        restrictionReason: 'SIGNIFICANT_ERROR',
        affectedStableLessonIds: [laterOnlyStableLessonId],
      });
      if (visibility.kind !== 'visibility_changed')
        throw new Error('Expected later affected-lesson visibility restriction.');

      await expect(
        TypeOrmCatalogCommerceSnapshotFactory.withManager(
          runner.manager,
        ).snapshots.lockPurchasableSnapshots({
          actorId: randomUUID(),
          courseIds: [initial.courseId],
        }),
      ).resolves.toEqual({
        kind: 'SUCCESS',
        snapshots: [
          {
            courseId: initial.courseId,
            courseRevisionId: laterRevisionId,
            priceMinorUnits: 275,
            currencyCode: 'USD',
          },
        ],
      });

      const rolledBack = await authoring.rollbackMinor({
        actorId: initial.moderatorId,
        courseId: initial.courseId,
        revisionId: laterRevisionId,
        expectedCourseVersion: 3,
        reason: 'Synthetic Commerce rollback proof.',
      });
      if (rolledBack.kind !== 'rolled_back') throw new Error('Expected MINOR rollback.');

      await expect(
        TypeOrmCatalogCommerceSnapshotFactory.withManager(
          runner.manager,
        ).snapshots.lockPurchasableSnapshots({
          actorId: randomUUID(),
          courseIds: [initial.courseId],
        }),
      ).resolves.toEqual({
        kind: 'SUCCESS',
        snapshots: [
          {
            courseId: initial.courseId,
            courseRevisionId: initial.revisionId,
            priceMinorUnits: 125,
            currencyCode: 'USD',
          },
        ],
      });
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('keeps the caller transaction usable for a valid null pointer normal failure', async () => {
    const fixture = await publishCourse(source, plan.schemaName, 0, 'USD');
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.query(
        `UPDATE "${plan.schemaName}".catalog_courses SET current_published_revision_id = NULL WHERE id = $1`,
        [fixture.courseId],
      );
      await runner.query(
        'CREATE TEMPORARY TABLE commerce_reread (request_key text PRIMARY KEY, value text NOT NULL) ON COMMIT DROP',
      );
      await runner.query('INSERT INTO commerce_reread (request_key, value) VALUES ($1, $2)', [
        'snapshot-reread',
        fixture.revisionId,
      ]);

      await expect(
        TypeOrmCatalogCommerceSnapshotFactory.withManager(
          runner.manager,
        ).snapshots.lockPurchasableSnapshots({
          actorId: randomUUID(),
          courseIds: [fixture.courseId],
        }),
      ).resolves.toEqual({
        kind: 'FAILURE',
        reason: 'COURSE_NOT_PURCHASABLE',
        courseId: fixture.courseId,
      });
      await expect(
        runner.query('SELECT value FROM commerce_reread WHERE request_key = $1', [
          'snapshot-reread',
        ]),
      ).resolves.toEqual([{ value: fixture.revisionId }]);
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('classifies a missing required visibility state as corruption rather than an ordinary unavailable course', async () => {
    const fixture = await publishCourse(source, plan.schemaName, 0, 'USD');
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.query(
        `DELETE FROM "${plan.schemaName}".catalog_course_public_visibility_states WHERE course_id = $1`,
        [fixture.courseId],
      );

      await expect(
        TypeOrmCatalogCommerceSnapshotFactory.withManager(
          runner.manager,
        ).snapshots.lockPurchasableSnapshots({
          actorId: randomUUID(),
          courseIds: [fixture.courseId],
        }),
      ).resolves.toEqual({
        kind: 'FAILURE',
        reason: 'CATALOG_SNAPSHOT_CORRUPT',
        courseId: fixture.courseId,
      });
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('throws a sanitized unavailable error for persistence failure and leaves full rollback to the caller', async () => {
    const fixture = await publishCourse(source, plan.schemaName, 0, 'USD');
    const runner = source.createQueryRunner();
    const rollbackProbeId = randomUUID();
    let rolledBack = false;
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.query(
        `INSERT INTO "${plan.schemaName}".identity_users (id, normalized_email, password_hash, created_at, updated_at)
         VALUES ($1, $2, 'test-hash', clock_timestamp(), clock_timestamp())`,
        [rollbackProbeId, `commerce-rollback-${rollbackProbeId}@example.test`],
      );
      await runner.query(
        `ALTER TABLE "${plan.schemaName}".catalog_course_public_visibility_states
           RENAME TO catalog_course_public_visibility_states_faulted`,
      );

      let failure: unknown;
      try {
        await TypeOrmCatalogCommerceSnapshotFactory.withManager(
          runner.manager,
        ).snapshots.lockPurchasableSnapshots({
          actorId: randomUUID(),
          courseIds: [fixture.courseId],
        });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(CatalogCommerceSnapshotUnavailableError);
      expect(failure).toMatchObject({
        name: 'CatalogCommerceSnapshotUnavailableError',
        code: 'catalog_commerce_snapshot_unavailable',
        message: 'Catalog Commerce snapshot is unavailable.',
      });
      expect(failure).not.toHaveProperty('cause');

      await runner.rollbackTransaction();
      rolledBack = true;
      await expect(
        source.query(`SELECT id FROM "${plan.schemaName}".identity_users WHERE id = $1`, [
          rollbackProbeId,
        ]),
      ).resolves.toEqual([]);
      await expect(
        source.query(
          `SELECT COUNT(*)::integer AS count
             FROM "${plan.schemaName}".catalog_course_public_visibility_states
            WHERE course_id = $1`,
          [fixture.courseId],
        ),
      ).resolves.toEqual([{ count: 1 }]);
    } finally {
      if (!rolledBack && runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('rejects duplicate, malformed, and invalid actor batches before it can read or lock a Course', async () => {
    const fixture = await publishCourse(source, plan.schemaName, 0, 'USD');
    const caller = source.createQueryRunner();
    await caller.connect();
    await caller.startTransaction();
    try {
      const query = jest.spyOn(caller.manager, 'query');
      const snapshots = TypeOrmCatalogCommerceSnapshotFactory.withManager(caller.manager).snapshots;

      await expect(
        snapshots.lockPurchasableSnapshots({
          actorId: randomUUID(),
          courseIds: [fixture.courseId, fixture.courseId.toUpperCase()],
        }),
      ).rejects.toMatchObject({
        name: 'CatalogCommerceSnapshotUnavailableError',
        code: 'catalog_commerce_snapshot_unavailable',
        message: 'Catalog Commerce snapshot is unavailable.',
      });
      expect(query).not.toHaveBeenCalled();

      query.mockClear();
      await expect(
        snapshots.lockPurchasableSnapshots({
          actorId: randomUUID(),
          courseIds: [fixture.courseId, 'not-a-uuid'],
        }),
      ).rejects.toMatchObject({
        name: 'CatalogCommerceSnapshotUnavailableError',
        code: 'catalog_commerce_snapshot_unavailable',
        message: 'Catalog Commerce snapshot is unavailable.',
      });
      expect(query).not.toHaveBeenCalled();

      query.mockClear();
      await expect(
        snapshots.lockPurchasableSnapshots({
          actorId: 'not-a-uuid',
          courseIds: [fixture.courseId],
        }),
      ).rejects.toMatchObject({
        name: 'CatalogCommerceSnapshotUnavailableError',
        code: 'catalog_commerce_snapshot_unavailable',
        message: 'Catalog Commerce snapshot is unavailable.',
      });
      expect(query).not.toHaveBeenCalled();

      query.mockClear();
      await expect(
        snapshots.lockPurchasableSnapshots({
          actorId: randomUUID(),
          courseIds: [fixture.courseId],
        }),
      ).resolves.toMatchObject({ kind: 'SUCCESS' });
      expect(query).toHaveBeenCalled();
      query.mockRestore();
    } finally {
      if (caller.isTransactionActive) await caller.rollbackTransaction();
      await caller.release();
    }
  });
});

async function persistedCommerceControls(
  runner: QueryRunner,
  schema: string,
  fixture: PublishedCourseFixture,
): Promise<unknown> {
  return runner.query(
    `SELECT course.id AS "courseId",
            course.current_published_revision_id AS "revisionId",
            revision.price_amount AS "priceMinorUnits",
            revision.price_currency AS "currencyCode"
       FROM "${schema}".catalog_courses course
       JOIN "${schema}".catalog_course_revisions revision
         ON revision.id = course.current_published_revision_id
       JOIN "${schema}".catalog_course_publication_history history
         ON history.course_id = course.id
        AND history.published_revision_id = revision.id
       JOIN "${schema}".catalog_course_public_visibility_states visibility
         ON visibility.course_id = course.id
      WHERE course.id = $1
        AND history.transition_kind = 'FIRST_PUBLICATION'
        AND visibility.listing_state = 'LISTED'
        AND visibility.restriction_scope = 'NONE'`,
    [fixture.courseId],
  );
}

async function selectedStableLessonId(
  runner: QueryRunner,
  schema: string,
  revisionId: string,
): Promise<string> {
  const rows = await runner.query(
    `SELECT stable_lesson_id AS "stableLessonId"
       FROM "${schema}".catalog_course_revision_lessons
      WHERE course_revision_id = $1
      ORDER BY lesson_order
      LIMIT 1`,
    [revisionId],
  );
  const stableLessonId = rows[0]?.stableLessonId;
  if (typeof stableLessonId !== 'string') throw new Error('Expected selected stable lesson.');
  return stableLessonId;
}

async function otherStableLessonId(
  runner: QueryRunner,
  schema: string,
  revisionId: string,
  excludedStableLessonId: string,
): Promise<string> {
  const rows = await runner.query(
    `SELECT stable_lesson_id AS "stableLessonId"
       FROM "${schema}".catalog_course_revision_lessons
      WHERE course_revision_id = $1
        AND stable_lesson_id <> $2
      ORDER BY lesson_order
      LIMIT 1`,
    [revisionId, excludedStableLessonId],
  );
  const stableLessonId = rows[0]?.stableLessonId;
  if (typeof stableLessonId !== 'string') throw new Error('Expected later-only stable lesson.');
  return stableLessonId;
}

async function publishCourse(
  source: DataSource,
  schema: string,
  priceAmount: number,
  priceCurrency: string,
): Promise<PublishedCourseFixture> {
  const ownerId = await insertActor(source, schema, 'commerce-owner');
  const moderatorId = await insertActor(source, schema, 'commerce-moderator');
  const runner = source.createQueryRunner();
  await runner.connect();
  await runner.startTransaction();
  try {
    const repository = new TypeOrmCatalogAuthoringRepository(runner.manager);
    const created = await repository.createInitial({
      actorId: ownerId,
      snapshot: {
        title: 'Commerce immutable price fixture',
        description: null,
        priceAmount,
        priceCurrency,
        lessons: [{ title: 'Lesson', order: 0, contentProvenanceId: null }],
      },
    });
    if (created.currentInitialCandidateId === null)
      throw new Error('Expected initial candidate for Commerce fixture.');
    const submitted = await repository.submitInitial({
      actorId: ownerId,
      courseId: created.courseId,
      revisionId: created.currentInitialCandidateId,
    });
    if (submitted.kind !== 'submitted') throw new Error('Expected initial submission.');
    const reviewed = await repository.reviewInitial({
      actorId: moderatorId,
      courseId: created.courseId,
      revisionId: created.currentInitialCandidateId,
      decision: 'ACCEPT',
      resolvedClassification: null,
      reason: null,
    });
    if (reviewed.kind !== 'reviewed') throw new Error('Expected accepted initial revision.');
    const published = await repository.publishInitial({
      actorId: moderatorId,
      courseId: created.courseId,
      revisionId: created.currentInitialCandidateId,
      expectedCourseVersion: 0,
    });
    if (published.kind !== 'published') throw new Error('Expected initial publication.');
    await runner.commitTransaction();
    return {
      courseId: created.courseId,
      moderatorId,
      ownerId,
      revisionId: published.publication.publishedRevisionId,
    };
  } catch (error) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
  }
}

async function insertActor(source: DataSource, schema: string, label: string): Promise<string> {
  const id = randomUUID();
  await source.query(
    `INSERT INTO "${schema}".identity_users (id, normalized_email, password_hash, created_at, updated_at)
     VALUES ($1, $2, 'test-hash', clock_timestamp(), clock_timestamp())`,
    [id, `${label}-${id}@example.test`],
  );
  return id;
}

async function loopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close((error) => {
        if (error !== undefined || address === null || typeof address === 'string')
          rejectPort(error ?? new Error('Expected loopback port.'));
        else resolvePort(address.port);
      });
    });
  });
}
