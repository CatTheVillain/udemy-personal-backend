import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { MigrationExecutor } from 'typeorm';

import { AppModule } from '../../src/app.module';
import { configureApplication } from '../../src/main';
import {
  DIRECT_FREE_MIGRATION_TIMESTAMP,
  DIRECT_FREE_REQUEST_TABLE,
} from './learning-direct-free.schema.fixture';
import {
  authenticateLearningActor,
  captureFor,
  insertIdentity,
  publishInitialFixture,
  startLearningApplication,
  startLearningDatabase,
  startLearningDatabaseAtDirectFreeMigration,
  type LearningDatabase,
} from './learning.fixture';
import {
  expectReviewProblem,
  getReview,
  grantReviewAcquisition,
  putReview,
  readReviews,
  REVIEW_TABLE,
} from './learning-review.fixture';

const REVIEW_MIGRATION_TIMESTAMP = 1762128000000;

describe('Private learner review PostgreSQL schema', () => {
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

  it('LR-AC-05: pre-data down is dependency-safe and post-data down preserves every row', async () => {
    const database = await startLearningDatabaseAtDirectFreeMigration();
    try {
      const { source, schema } = database;
      const reviewTable = `${schema}.${REVIEW_TABLE}`;
      const enrollmentTable = `${schema}.learning_enrollments`;
      const course = await publishInitialFixture(source, []);
      const learnerId = await insertIdentity(source.manager, schema);
      // Recreate the historical review migration's window after checking its successor is empty.
      await expect(
        source.query(`SELECT timestamp FROM ${schema}.migrations ORDER BY id DESC LIMIT 1`),
      ).resolves.toEqual([{ timestamp: String(DIRECT_FREE_MIGRATION_TIMESTAMP) }]);
      await expect(
        source.query(`SELECT count(*)::int AS count FROM ${schema}.${DIRECT_FREE_REQUEST_TABLE}`),
      ).resolves.toEqual([{ count: 0 }]);
      await expect(
        source.query(
          `SELECT count(*)::int AS count FROM ${enrollmentTable} WHERE direct_free_origin_key IS NOT NULL`,
        ),
      ).resolves.toEqual([{ count: 0 }]);
      await source.undoLastMigration();

      const migrations: readonly AppliedMigration[] = await source.query(
        `SELECT timestamp FROM ${schema}.migrations ORDER BY id DESC LIMIT 1`,
      );
      // Pin the exact down target before invoking the generic TypeORM undo operation.
      expect(migrations).toEqual([{ timestamp: String(REVIEW_MIGRATION_TIMESTAMP) }]);
      const dependencies = `${schema}.blr_review_dependency`;
      await source.query(`CREATE VIEW ${dependencies} AS SELECT id FROM ${reviewTable}`);
      try {
        await expect(source.undoLastMigration()).rejects.toThrow();
        await expect(source.query(`SELECT id FROM ${dependencies}`)).resolves.toEqual([]);
      } finally {
        await source.query(`DROP VIEW ${dependencies}`);
      }

      await source.undoLastMigration();
      await expect(
        source.query('SELECT to_regclass($1) AS review', [reviewTable]),
      ).resolves.toEqual([{ review: null }]);
      await expect(
        source.query('SELECT to_regclass($1) IS NOT NULL AS enrollment', [enrollmentTable]),
      ).resolves.toEqual([{ enrollment: true }]);
      const pending = await new MigrationExecutor(source).getPendingMigrations();
      const review = pending.find(
        (migration) => migration.timestamp === REVIEW_MIGRATION_TIMESTAMP,
      );
      if (review === undefined)
        throw new Error('Expected the historical review migration to be pending.');
      await source.transaction(async (manager) => {
        const executor = new MigrationExecutor(source, manager.queryRunner);
        await expect(executor.executeMigration(review)).resolves.toEqual(
          expect.objectContaining({ timestamp: REVIEW_MIGRATION_TIMESTAMP }),
        );
      });

      const insert = `INSERT INTO ${reviewTable}
       (id, course_id, learner_id, rating, body, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6)`;
      const id = randomUUID();
      const writtenAt = '2026-12-13T04:05:06.789+05:00';
      for (const [rating, body] of [
        [0, null],
        [6, 'review'],
        [3, ''],
        [3, '😀'.repeat(2001)],
      ]) {
        await expect(
          source.query(insert, [id, course.id, learnerId, rating, body, writtenAt]),
        ).rejects.toMatchObject({ driverError: { code: '23514' } });
      }
      expect(await readReviews(database, course.id)).toEqual([]);
      await source.query(insert, [id, course.id, learnerId, 5, null, writtenAt]);
      await expect(
        source.query(insert, [randomUUID(), course.id, learnerId, 1, 'duplicate', writtenAt]),
      ).rejects.toMatchObject({ driverError: { code: '23505' } });
      await expect(
        source.query(
          `SELECT pg_typeof(created_at)::text AS created, pg_typeof(updated_at)::text AS updated
                      FROM ${reviewTable} WHERE id = $1`,
          [id],
        ),
      ).resolves.toEqual([
        { created: 'timestamp with time zone', updated: 'timestamp with time zone' },
      ]);
      const expected = [
        {
          id,
          course_id: course.id,
          learner_id: learnerId,
          rating: 5,
          body: null,
          created_at: new Date(writtenAt),
          updated_at: new Date(writtenAt),
        },
      ];
      expect(await readReviews(database, course.id)).toEqual(expected);
      await expect(source.undoLastMigration()).rejects.toThrow();
      expect(await readReviews(database, course.id)).toEqual(expected);
      await expect(
        source.query(`SELECT timestamp FROM ${schema}.migrations ORDER BY id DESC LIMIT 1`),
      ).resolves.toEqual(migrations);
      // Restore the Direct Free successor after proving the populated review down is guarded.
      await expect(source.runMigrations()).resolves.toEqual([
        expect.objectContaining({ timestamp: DIRECT_FREE_MIGRATION_TIMESTAMP }),
      ]);
    } finally {
      await database.close();
    }
  });

  it('LR-AC-02/04/06: competing combined PUTs keep one entire submission and one identity', async () => {
    const { source } = database;
    const actor = await authenticateLearningActor(app, source);
    const course = await publishInitialFixture(source, []);
    await source.transaction((manager) =>
      grantReviewAcquisition(manager, captureFor(actor.id, course)),
    );
    const first = { rating: 1, body: 'First pair' };
    const second = { rating: 5, body: 'Second pair' };
    const [one, two] = await Promise.all([
      putReview(app, actor, course.id, first).expect(200),
      putReview(app, actor, course.id, second).expect(200),
    ]);
    expect(one.body.data).toMatchObject(first);
    expect(two.body.data).toMatchObject(second);
    expect(one.body.data.createdAt).toBe(two.body.data.createdAt);
    const rows = await readReviews(database, course.id);
    const [stored] = rows;
    if (stored === undefined) throw new Error('Concurrent submissions have no durable result.');
    expect(rows).toHaveLength(1);
    expect([first, second]).toContainEqual({ rating: stored.rating, body: stored.body });
    expect(
      await getReview(app, actor, course.id)
        .expect(200)
        .then((response) => response.body),
    ).toEqual({
      data: {
        courseId: course.id,
        rating: stored.rating,
        body: stored.body,
        createdAt: stored.created_at.toISOString(),
        updatedAt: stored.updated_at.toISOString(),
      },
    });
  });

  it('LR-AC-04/06/07: a real deferred database failure rolls back the whole review update', async () => {
    const { source, schema } = database;
    const actor = await authenticateLearningActor(app, source);
    const course = await publishInitialFixture(source, []);
    await source.transaction((manager) =>
      grantReviewAcquisition(manager, captureFor(actor.id, course)),
    );
    const initial = await putReview(app, actor, course.id, { rating: 3, body: 'Original' }).expect(
      200,
    );
    const previouslyCommitted = await readReviews(database, course.id);
    const rollbackMarker = 'SYNTHETIC_PRIVATE_SQL_FAILURE';
    const reject = `${schema}.blr_reject_review_commit`;
    const reviewTable = `${schema}.${REVIEW_TABLE}`;
    await source.query(
      `CREATE FUNCTION ${reject}() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
           RAISE EXCEPTION '${rollbackMarker}' USING ERRCODE = '23514';
         END;
         $$`,
    );
    await source.query(
      `CREATE CONSTRAINT TRIGGER blr_reject_review_commit
         AFTER UPDATE ON ${reviewTable} DEFERRABLE INITIALLY DEFERRED
         FOR EACH ROW WHEN (NEW.course_id = '${course.id}'::uuid)
         EXECUTE FUNCTION ${reject}()`,
    );
    try {
      const failed = await putReview(app, actor, course.id, {
        rating: 1,
        body: 'Rejected at commit',
      });
      expectReviewProblem(failed, 'INTERNAL_ERROR', [
        rollbackMarker,
        'Rejected at commit',
        actor.id,
      ]);
      expect(await readReviews(database, course.id)).toEqual(previouslyCommitted);
      expect((await getReview(app, actor, course.id).expect(200)).body).toEqual(initial.body);
    } finally {
      await source.query(`DROP TRIGGER blr_reject_review_commit ON ${reviewTable}`);
      await source.query(`DROP FUNCTION ${reject}()`);
    }
    await putReview(app, actor, course.id, { rating: 1, body: 'Valid after rollback' }).expect(200);
  });
});

interface AppliedMigration {
  readonly timestamp: string;
}
