import type { MigrationInterface, QueryRunner } from 'typeorm';
import { identityMigrationSchema } from './identity-migration-schema';

export class AddLearningEnrollmentAndProgress1762041600000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    await queryRunner.query(`
      CREATE TABLE ${schema}.learning_enrollments (
        enrollment_id uuid PRIMARY KEY,
        acquisition_id uuid NOT NULL CONSTRAINT uq_learning_enrollment_acquisition UNIQUE,
        learner_id uuid NOT NULL REFERENCES ${schema}.identity_users(id),
        course_id uuid NOT NULL,
        acquired_course_revision_id uuid NOT NULL,
        captured_order_id uuid NOT NULL,
        captured_attempt_reservation_id uuid NOT NULL,
        captured_at timestamptz(3) NOT NULL,
        status varchar(7) NOT NULL,
        revocation_source_order_id uuid,
        revocation_source_event_id uuid,
        revoked_at timestamptz(3),
        updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT fk_learning_enrollment_course_revision
          FOREIGN KEY (course_id, acquired_course_revision_id)
          REFERENCES ${schema}.catalog_course_revisions(course_id, id),
        CONSTRAINT chk_learning_enrollment_revocation
          CHECK (
            (status = 'ACTIVE' AND revocation_source_order_id IS NULL
              AND revocation_source_event_id IS NULL AND revoked_at IS NULL)
            OR
            (status = 'REVOKED' AND revocation_source_order_id IS NOT NULL
              AND revocation_source_event_id IS NOT NULL AND revoked_at IS NOT NULL)
          )
      );

      CREATE INDEX ix_learning_enrollment_course_status
        ON ${schema}.learning_enrollments (learner_id, course_id, status);
      CREATE INDEX ix_learning_enrollment_revision_status
        ON ${schema}.learning_enrollments (learner_id, acquired_course_revision_id, status);
      CREATE INDEX ix_learning_enrollment_history
        ON ${schema}.learning_enrollments (learner_id, updated_at DESC, enrollment_id DESC);

      CREATE TABLE ${schema}.learning_lesson_progress (
        learner_id uuid NOT NULL REFERENCES ${schema}.identity_users(id),
        acquired_course_revision_id uuid NOT NULL REFERENCES ${schema}.catalog_course_revisions(id),
        stable_lesson_id uuid NOT NULL,
        completed_at timestamptz(3),
        created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT pk_learning_lesson_progress
          PRIMARY KEY (learner_id, acquired_course_revision_id, stable_lesson_id)
      );
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    await queryRunner.query(`
      LOCK TABLE ${schema}.learning_enrollments, ${schema}.learning_lesson_progress
        IN ACCESS EXCLUSIVE MODE;
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM ${schema}.learning_enrollments)
          OR EXISTS (SELECT 1 FROM ${schema}.learning_lesson_progress) THEN
          RAISE EXCEPTION 'Learning history requires a forward migration';
        END IF;
      END $$;
      DROP TABLE ${schema}.learning_lesson_progress;
      DROP TABLE ${schema}.learning_enrollments;
    `);
  }
}
