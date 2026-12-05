import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';

import { DataSource, QueryRunner } from 'typeorm';

import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import { TypeOrmEffectiveMinorRevisionRepository } from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-effective-minor-revision.repository';
import { TypeOrmCatalogLearningSnapshotFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-learning-snapshot.factory';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  IsolatedPostgresPlan,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';

describe('Catalog Learning snapshot manager scope', () => {
  let source: DataSource;
  let plan: IsolatedPostgresPlan;
  let cleanup: (() => Promise<void>) | undefined;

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

  it('keeps caller-transaction selection invisible to the existing effective MINOR reader', async () => {
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const fixture = await insertPrivateCurrentSelection(runner, plan.schemaName);
      const resolver = new TypeOrmEffectiveMinorRevisionRepository(source);

      await expect(
        resolver.resolve({
          acquiredRevisionId: fixture.revisionId,
          currentPublishedRevisionId: fixture.revisionId,
        }),
      ).rejects.toThrow('Catalog current selection is unavailable.');
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('resolves the caller-transaction snapshot through the supplied manager only', async () => {
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const fixture = await insertPrivateCurrentSelection(runner, plan.schemaName);
      const ports = TypeOrmCatalogLearningSnapshotFactory.withManager(runner.manager);

      await expect(
        ports.snapshot.resolve({
          actorId: randomUUID(),
          courseId: fixture.courseId,
          acquiredCourseRevisionId: fixture.revisionId,
        }),
      ).resolves.toEqual({
        courseId: fixture.courseId,
        acquiredCourseRevisionId: fixture.revisionId,
        courseOwnerId: fixture.ownerId,
        currentPublishedRevisionId: fixture.revisionId,
        authorizedContentRevisionId: fixture.revisionId,
        authorizedContentKind: 'INITIAL',
        restriction: { scope: 'NONE', affectedStableLessonIds: [] },
        lessons: [{ stableLessonId: fixture.lessonId, title: 'private lesson', order: 0 }],
      });

      await expect(
        new TypeOrmEffectiveMinorRevisionRepository(source).resolve({
          acquiredRevisionId: fixture.revisionId,
          currentPublishedRevisionId: fixture.revisionId,
        }),
      ).rejects.toThrow('Catalog current selection is unavailable.');
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('fails closed when the requested course does not own the acquired revision', async () => {
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const fixture = await insertPrivateCurrentSelection(runner, plan.schemaName);
      const otherCourse = await insertPrivateCurrentSelection(runner, plan.schemaName);
      await expect(
        TypeOrmCatalogLearningSnapshotFactory.withManager(runner.manager).snapshot.resolve({
          actorId: randomUUID(),
          courseId: otherCourse.courseId,
          acquiredCourseRevisionId: fixture.revisionId,
        }),
      ).resolves.toBeNull();
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('returns only granular restriction facts and no purchaser reason', async () => {
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const fixture = await insertPrivateCurrentSelection(runner, plan.schemaName);
      await setTrustedRestriction(runner, plan.schemaName, fixture, 'WHOLE_COURSE', []);
      const ports = TypeOrmCatalogLearningSnapshotFactory.withManager(runner.manager);

      await expect(
        ports.snapshot.resolve({
          actorId: randomUUID(),
          courseId: fixture.courseId,
          acquiredCourseRevisionId: fixture.revisionId,
        }),
      ).resolves.toMatchObject({
        restriction: { scope: 'WHOLE_COURSE', affectedStableLessonIds: [] },
      });
      await expect(
        ports.restriction.resolve({ actorId: randomUUID(), courseId: fixture.courseId }),
      ).resolves.toEqual({ restricted: true, publicReason: null });
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('preserves affected identities without treating a newer-only identity as whole-course denial', async () => {
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const fixture = await insertPrivateCurrentSelection(runner, plan.schemaName);
      const newerOnlyLessonId = randomUUID();
      await insertSealedKnownLesson(runner, plan.schemaName, fixture, newerOnlyLessonId);
      await setTrustedRestriction(runner, plan.schemaName, fixture, 'AFFECTED_LESSONS', [
        newerOnlyLessonId,
      ]);
      const ports = TypeOrmCatalogLearningSnapshotFactory.withManager(runner.manager);

      await expect(
        ports.snapshot.resolve({
          actorId: randomUUID(),
          courseId: fixture.courseId,
          acquiredCourseRevisionId: fixture.revisionId,
        }),
      ).resolves.toMatchObject({
        restriction: {
          scope: 'AFFECTED_LESSONS',
          affectedStableLessonIds: [newerOnlyLessonId],
        },
        lessons: [{ stableLessonId: fixture.lessonId, title: 'private lesson', order: 0 }],
      });
      await expect(
        ports.restriction.resolve({ actorId: randomUUID(), courseId: fixture.courseId }),
      ).resolves.toEqual({ restricted: true, publicReason: null });
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('fails closed when visibility provenance is absent or affected identity provenance is forged', async () => {
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const fixture = await insertPrivateCurrentSelection(runner, plan.schemaName);
      await runner.query(
        `DELETE FROM "${plan.schemaName}".catalog_course_public_visibility_states WHERE course_id = $1`,
        [fixture.courseId],
      );
      const ports = TypeOrmCatalogLearningSnapshotFactory.withManager(runner.manager);
      await expect(
        ports.snapshot.resolve({
          actorId: randomUUID(),
          courseId: fixture.courseId,
          acquiredCourseRevisionId: fixture.revisionId,
        }),
      ).resolves.toBeNull();
      await expect(
        ports.restriction.resolve({ actorId: randomUUID(), courseId: fixture.courseId }),
      ).resolves.toEqual({ restricted: true, publicReason: null });
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('fails closed when a trusted-shaped affected restriction contains an unknown stable identity', async () => {
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const fixture = await insertPrivateCurrentSelection(runner, plan.schemaName);
      await setTrustedRestriction(runner, plan.schemaName, fixture, 'AFFECTED_LESSONS', [
        randomUUID(),
      ]);
      const ports = TypeOrmCatalogLearningSnapshotFactory.withManager(runner.manager);
      await expect(
        ports.snapshot.resolve({
          actorId: randomUUID(),
          courseId: fixture.courseId,
          acquiredCourseRevisionId: fixture.revisionId,
        }),
      ).resolves.toBeNull();
      await expect(
        ports.restriction.resolve({ actorId: randomUUID(), courseId: fixture.courseId }),
      ).resolves.toEqual({ restricted: true, publicReason: null });
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('selects the newest active MINOR descendant but keeps the acquired immutable revision when no current pointer exists', async () => {
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const fixture = await insertPrivateCurrentSelection(runner, plan.schemaName);
      const minorRevisionId = await publishMinorRevision(runner, plan.schemaName, fixture);
      const ports = TypeOrmCatalogLearningSnapshotFactory.withManager(runner.manager);

      await expect(
        ports.snapshot.resolve({
          actorId: randomUUID(),
          courseId: fixture.courseId,
          acquiredCourseRevisionId: fixture.revisionId,
        }),
      ).resolves.toMatchObject({
        currentPublishedRevisionId: minorRevisionId,
        authorizedContentRevisionId: minorRevisionId,
        authorizedContentKind: 'MINOR',
      });

      await runner.query(
        `UPDATE "${plan.schemaName}".catalog_courses SET current_published_revision_id = NULL WHERE id = $1`,
        [fixture.courseId],
      );
      await expect(
        ports.snapshot.resolve({
          actorId: randomUUID(),
          courseId: fixture.courseId,
          acquiredCourseRevisionId: fixture.revisionId,
        }),
      ).resolves.toMatchObject({
        currentPublishedRevisionId: null,
        authorizedContentRevisionId: fixture.revisionId,
        authorizedContentKind: 'INITIAL',
      });
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('denies an accepted sealed revision that was never published', async () => {
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const fixture = await insertPrivateCurrentSelection(runner, plan.schemaName);
      const unpublishedRevisionId = await insertSealedKnownLesson(
        runner,
        plan.schemaName,
        fixture,
        randomUUID(),
      );
      await expect(
        TypeOrmCatalogLearningSnapshotFactory.withManager(runner.manager).snapshot.resolve({
          actorId: randomUUID(),
          courseId: fixture.courseId,
          acquiredCourseRevisionId: unpublishedRevisionId,
        }),
      ).resolves.toBeNull();
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('retains a trusted restored NONE restriction fact from a moderation event', async () => {
    const runner = source.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const fixture = await insertPrivateCurrentSelection(runner, plan.schemaName);
      await setTrustedRestoredRestriction(runner, plan.schemaName, fixture);
      await expect(
        TypeOrmCatalogLearningSnapshotFactory.withManager(runner.manager).snapshot.resolve({
          actorId: randomUUID(),
          courseId: fixture.courseId,
          acquiredCourseRevisionId: fixture.revisionId,
        }),
      ).resolves.toMatchObject({ restriction: { scope: 'NONE', affectedStableLessonIds: [] } });
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });
});

async function insertPrivateCurrentSelection(
  runner: QueryRunner,
  schema: string,
): Promise<CatalogLearningFixture> {
  const ownerId = randomUUID();
  const courseId = randomUUID();
  const revisionId = randomUUID();
  const historyId = randomUUID();
  const lessonId = randomUUID();
  const quoted = `"${schema}"`;

  await runner.query(
    `INSERT INTO ${quoted}.identity_users (id, normalized_email, password_hash, created_at, updated_at)
     VALUES ($1, $2, 'test-hash', clock_timestamp(), clock_timestamp())`,
    [ownerId, `owner-${ownerId}@example.test`],
  );
  await runner.query(
    `INSERT INTO ${quoted}.catalog_courses (id, owner_id, course_version)
     VALUES ($1, $2, 0)`,
    [courseId, ownerId],
  );
  await runner.query(
    `INSERT INTO ${quoted}.catalog_course_revisions
       (id, course_id, revision_number, initial_generation, kind, lifecycle, title, price_amount, price_currency)
     VALUES ($1, $2, 1, 1, 'INITIAL', 'DRAFT', 'private initial', 0, 'USD')`,
    [revisionId, courseId],
  );
  await runner.query(
    `INSERT INTO ${quoted}.catalog_course_revision_lessons
       (course_revision_id, stable_lesson_id, title, lesson_order)
     VALUES ($1, $2, 'private lesson', 0)`,
    [revisionId, lessonId],
  );
  await runner.query(
    `UPDATE ${quoted}.catalog_course_revisions SET lifecycle = 'ACCEPTED' WHERE id = $1`,
    [revisionId],
  );
  await runner.query(
    `UPDATE ${quoted}.catalog_courses
        SET current_published_revision_id = $2, course_version = 1
      WHERE id = $1`,
    [courseId, revisionId],
  );
  await runner.query(
    `INSERT INTO ${quoted}.catalog_course_publication_history
       (id, course_id, published_revision_id, published_by_id, course_version, transition_kind)
     VALUES ($1, $2, $3, $4, 1, 'FIRST_PUBLICATION')`,
    [historyId, courseId, revisionId, ownerId],
  );
  await runner.query(
    `INSERT INTO ${quoted}.catalog_course_public_listings (course_id, publication_history_id)
     VALUES ($1, $2)`,
    [courseId, historyId],
  );
  await runner.query(
    `INSERT INTO ${quoted}.catalog_course_public_visibility_states
       (course_id, listing_state, listing_reason, restriction_scope, restriction_reason,
        course_version, marker_history_id, source_kind)
     VALUES ($1, 'LISTED', 'NONE', 'NONE', 'NONE', 1, $2, 'INITIAL_MARKER')`,
    [courseId, historyId],
  );
  return { courseId, lessonId, ownerId, revisionId };
}

type RestrictionScope = 'WHOLE_COURSE' | 'AFFECTED_LESSONS';

interface CatalogLearningFixture {
  readonly courseId: string;
  readonly lessonId: string;
  readonly ownerId: string;
  readonly revisionId: string;
}

async function setTrustedRestriction(
  runner: QueryRunner,
  schema: string,
  fixture: CatalogLearningFixture,
  scope: RestrictionScope,
  affectedStableLessonIds: readonly string[],
): Promise<void> {
  const eventId = randomUUID();
  const quoted = `"${schema}"`;
  await runner.query(`UPDATE ${quoted}.catalog_courses SET course_version = 2 WHERE id = $1`, [
    fixture.courseId,
  ]);
  await runner.query(
    `INSERT INTO ${quoted}.catalog_course_public_visibility_events
       (id, course_id, actor_id, action, before_listing_state, before_listing_reason,
        before_restriction_scope, before_restriction_reason, after_listing_state,
        after_listing_reason, after_restriction_scope, after_restriction_reason,
        expected_course_version, resulting_course_version, affected_lesson_count, restriction_reason)
     VALUES ($1, $2, $3, $4, 'LISTED', 'NONE', 'NONE', 'NONE', 'LISTED', 'NONE',
             $5, 'SIGNIFICANT_ERROR', 1, 2, $6, 'SIGNIFICANT_ERROR')`,
    [
      eventId,
      fixture.courseId,
      fixture.ownerId,
      scope === 'WHOLE_COURSE' ? 'RESTRICT_WHOLE_COURSE' : 'RESTRICT_AFFECTED_LESSONS',
      scope,
      affectedStableLessonIds.length,
    ],
  );
  for (const stableLessonId of affectedStableLessonIds) {
    await runner.query(
      `INSERT INTO ${quoted}.catalog_course_public_visibility_event_affected_lessons
         (event_id, stable_lesson_id) VALUES ($1, $2)`,
      [eventId, stableLessonId],
    );
  }
  await runner.query(
    `UPDATE ${quoted}.catalog_course_public_visibility_states
        SET restriction_scope = $2, restriction_reason = 'SIGNIFICANT_ERROR', course_version = 2,
            current_event_id = $3, marker_history_id = NULL, source_kind = 'MODERATION_EVENT'
      WHERE course_id = $1`,
    [fixture.courseId, scope, eventId],
  );
}

async function insertSealedKnownLesson(
  runner: QueryRunner,
  schema: string,
  fixture: CatalogLearningFixture,
  stableLessonId: string,
): Promise<string> {
  const revisionId = randomUUID();
  const quoted = `"${schema}"`;
  await runner.query(
    `INSERT INTO ${quoted}.catalog_course_revisions
       (id, course_id, revision_number, kind, lifecycle, source_revision_id, base_course_version,
        minor_lineage_root_revision_id, title, price_amount, price_currency)
     VALUES ($1, $2, 2, 'MINOR', 'DRAFT',
             (SELECT current_published_revision_id FROM ${quoted}.catalog_courses WHERE id = $2),
             1, (SELECT current_published_revision_id FROM ${quoted}.catalog_courses WHERE id = $2),
             'newer lesson source', 0, 'USD')`,
    [revisionId, fixture.courseId],
  );
  await runner.query(
    `INSERT INTO ${quoted}.catalog_course_revision_lessons
       (course_revision_id, stable_lesson_id, title, lesson_order)
     VALUES ($1, $2, 'newer lesson', 1)`,
    [revisionId, stableLessonId],
  );
  await runner.query(
    `UPDATE ${quoted}.catalog_course_revisions SET lifecycle = 'ACCEPTED' WHERE id = $1`,
    [revisionId],
  );
  await runner.query(
    `INSERT INTO ${quoted}.catalog_course_revision_membership_seals (course_revision_id) VALUES ($1)`,
    [revisionId],
  );
  return revisionId;
}

async function publishMinorRevision(
  runner: QueryRunner,
  schema: string,
  fixture: CatalogLearningFixture,
): Promise<string> {
  const revisionId = await insertSealedKnownLesson(runner, schema, fixture, randomUUID());
  const historyId = randomUUID();
  const quoted = `"${schema}"`;
  await runner.query(
    `UPDATE ${quoted}.catalog_courses
        SET current_published_revision_id = $2, course_version = 2
      WHERE id = $1`,
    [fixture.courseId, revisionId],
  );
  await runner.query(
    `INSERT INTO ${quoted}.catalog_course_publication_history
       (id, course_id, published_revision_id, previous_published_revision_id, published_by_id,
        course_version, transition_kind)
     VALUES ($1, $2, $3, $4, $5, 2, 'LATER_PUBLICATION')`,
    [historyId, fixture.courseId, revisionId, fixture.revisionId, fixture.ownerId],
  );
  await runner.query(
    `UPDATE ${quoted}.catalog_course_public_visibility_states SET course_version = 2 WHERE course_id = $1`,
    [fixture.courseId],
  );
  return revisionId;
}

async function setTrustedRestoredRestriction(
  runner: QueryRunner,
  schema: string,
  fixture: CatalogLearningFixture,
): Promise<void> {
  const eventId = randomUUID();
  const quoted = `"${schema}"`;
  await runner.query(`UPDATE ${quoted}.catalog_courses SET course_version = 2 WHERE id = $1`, [
    fixture.courseId,
  ]);
  await runner.query(
    `INSERT INTO ${quoted}.catalog_course_public_visibility_events
       (id, course_id, actor_id, action, before_listing_state, before_listing_reason,
        before_restriction_scope, before_restriction_reason, after_listing_state,
        after_listing_reason, after_restriction_scope, after_restriction_reason,
        expected_course_version, resulting_course_version, affected_lesson_count)
     VALUES ($1, $2, $3, 'RESTORE_RESTRICTION', 'LISTED', 'NONE', 'WHOLE_COURSE',
             'SIGNIFICANT_ERROR', 'LISTED', 'NONE', 'NONE', 'NONE', 1, 2, 0)`,
    [eventId, fixture.courseId, fixture.ownerId],
  );
  await runner.query(
    `UPDATE ${quoted}.catalog_course_public_visibility_states
        SET restriction_scope = 'NONE', restriction_reason = 'NONE', course_version = 2,
            current_event_id = $2, marker_history_id = NULL, source_kind = 'MODERATION_EVENT'
      WHERE course_id = $1`,
    [fixture.courseId, eventId],
  );
}

async function loopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        rejectPort(new Error('Loopback port allocation returned no numeric port.'));
        return;
      }
      server.close((error) =>
        error === undefined ? resolvePort(address.port) : rejectPort(error),
      );
    });
  });
}
