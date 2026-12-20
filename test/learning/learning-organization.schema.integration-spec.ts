import { randomUUID } from 'node:crypto';

import { DataSource } from 'typeorm';

import { AddLearningEnrollmentOrganization1762387200000 } from '../../src/migrations/1762387200000-add-learning-enrollment-organization';
import { createIdentityDatabaseOptions } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import {
  freeEnrollment,
  insertEnrollment,
  insertFreePair,
  paidEnrollment,
} from './learning-direct-free.schema.fixture';
import {
  databaseSchema,
  insertIdentity,
  publishInitialFixture,
  startLearningDatabaseAtDirectFreeMigration,
} from './learning.fixture';

describe('Learning enrollment organization PostgreSQL migration', () => {
  it('upgrades preexisting paid and direct-free history additively with defaults and partial indexes', async () => {
    const database = await startLearningDatabaseAtDirectFreeMigration();
    const { source, schema } = database;
    let upgraded: DataSource | undefined;
    try {
      const lessonId = randomUUID();
      const course = await publishInitialFixture(source, [
        { id: lessonId, title: 'Retained organization history', order: 0 },
      ]);
      const learnerId = await insertIdentity(source.manager, schema);
      const scope = { learnerId, courseId: course.id, revisionId: course.revisionId };
      const paid = paidEnrollment(scope, true);
      const directFree = freeEnrollment(scope);
      const revokedDirectFree = freeEnrollment(scope, true);
      await source.transaction(async (manager) => {
        await insertEnrollment(manager, schema, paid);
        await insertFreePair(manager, schema, directFree);
        await insertFreePair(manager, schema, revokedDirectFree);
        await manager.query(
          `INSERT INTO ${schema}.learning_lesson_progress
            (learner_id, acquired_course_revision_id, stable_lesson_id, completed_at)
           VALUES ($1, $2, $3, $4)`,
          [learnerId, course.revisionId, lessonId, '2026-12-12T00:00:00.123Z'],
        );
      });
      const before = await preservedHistory(source, schema, learnerId);
      const beforeProgress = await preservedProgress(source, schema, learnerId, course.revisionId);
      const options = source.options;
      if (options.type !== 'postgres') throw new Error('Expected isolated PostgreSQL.');
      await source.destroy();
      upgraded = new DataSource({
        ...createIdentityDatabaseOptions({
          host: String(options.host),
          port: Number(options.port),
          username: String(options.username),
          password: String(options.password),
          database: String(options.database),
          schema: String(options.schema),
        }),
        migrations: [AddLearningEnrollmentOrganization1762387200000],
      });
      await upgraded.initialize();
      await expect(upgraded.runMigrations()).resolves.toEqual([
        expect.objectContaining({ timestamp: 1762387200000 }),
      ]);
      const upgradedSchema = databaseSchema(upgraded);

      await expect(preservedHistory(upgraded, upgradedSchema, learnerId)).resolves.toEqual(before);
      await expect(
        preservedProgress(upgraded, upgradedSchema, learnerId, course.revisionId),
      ).resolves.toEqual(beforeProgress);
      await expect(
        upgraded.query(
          `SELECT enrollment_id, archived_at, organization_version::text
           FROM ${upgradedSchema}.learning_enrollments
           WHERE learner_id = $1 ORDER BY enrollment_id`,
          [learnerId],
        ),
      ).resolves.toEqual(
        [directFree.enrollmentId, paid.enrollmentId, revokedDirectFree.enrollmentId]
          .sort()
          .map((enrollment_id) => ({
            enrollment_id,
            archived_at: null,
            organization_version: '0',
          })),
      );
      await expect(
        upgraded.query(
          `UPDATE ${upgradedSchema}.learning_enrollments SET organization_version = -1
           WHERE enrollment_id = $1`,
          [paid.enrollmentId],
        ),
      ).rejects.toMatchObject({
        driverError: { code: '23514', constraint: 'chk_learning_enrollment_organization_version' },
      });
      await expect(
        upgraded.query(
          `SELECT indexname FROM pg_indexes
           WHERE schemaname = $1
             AND tablename = 'learning_enrollments'
             AND indexname IN ('idx_learning_enrollment_active_history', 'idx_learning_enrollment_archived_history')
           ORDER BY indexname`,
          [upgradedSchema.slice(1, -1)],
        ),
      ).resolves.toEqual([
        { indexname: 'idx_learning_enrollment_active_history' },
        { indexname: 'idx_learning_enrollment_archived_history' },
      ]);
      await expect(new AddLearningEnrollmentOrganization1762387200000().down()).rejects.toThrow(
        'forward-only',
      );
    } finally {
      if (upgraded?.isInitialized) await upgraded.destroy();
      await database.close();
    }
  });
});

async function preservedHistory(
  source: DataSource,
  schema: string,
  learnerId: string,
): Promise<unknown> {
  return source.query(
    `SELECT enrollment_id, acquisition_id, learner_id, course_id, acquired_course_revision_id,
            captured_order_id, captured_attempt_reservation_id, captured_at, status,
            revocation_source_order_id, revocation_source_event_id, revoked_at, direct_free_origin_key,
            updated_at
     FROM ${schema}.learning_enrollments WHERE learner_id = $1 ORDER BY enrollment_id`,
    [learnerId],
  );
}

async function preservedProgress(
  source: DataSource,
  schema: string,
  learnerId: string,
  revisionId: string,
): Promise<unknown> {
  return source.query(
    `SELECT learner_id, acquired_course_revision_id, stable_lesson_id, completed_at, created_at, updated_at
       FROM ${schema}.learning_lesson_progress
      WHERE learner_id = $1 AND acquired_course_revision_id = $2
      ORDER BY stable_lesson_id`,
    [learnerId, revisionId],
  );
}
