import type { MigrationInterface, QueryRunner } from 'typeorm';
import { identityMigrationSchema } from './identity-migration-schema';

export class AddLearningDirectFreeAcquisitions1762214400000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    await queryRunner.query(`
      ALTER TABLE ${schema}.learning_enrollments
        ADD COLUMN direct_free_origin_key uuid,
        ALTER COLUMN captured_order_id DROP NOT NULL,
        ALTER COLUMN captured_attempt_reservation_id DROP NOT NULL,
        ALTER COLUMN captured_at DROP NOT NULL,
        DROP CONSTRAINT chk_learning_enrollment_revocation,
        ADD CONSTRAINT chk_learning_enrollment_revocation CHECK (
          (status = 'ACTIVE' AND revocation_source_order_id IS NULL
            AND revocation_source_event_id IS NULL AND revoked_at IS NULL)
          OR (status = 'REVOKED' AND revoked_at IS NOT NULL AND (
            (direct_free_origin_key IS NULL AND revocation_source_order_id IS NOT NULL
              AND revocation_source_event_id IS NOT NULL)
            OR (direct_free_origin_key IS NOT NULL AND revocation_source_order_id IS NULL
              AND revocation_source_event_id IS NULL)
          ))
        ),
        ADD CONSTRAINT chk_learning_enrollment_acquisition_source CHECK (
          (direct_free_origin_key IS NULL AND captured_order_id IS NOT NULL
            AND captured_attempt_reservation_id IS NOT NULL AND captured_at IS NOT NULL)
          OR (direct_free_origin_key IS NOT NULL AND captured_order_id IS NULL
            AND captured_attempt_reservation_id IS NULL AND captured_at IS NULL)
        ),
        ADD CONSTRAINT uq_learning_enrollment_exact_target
          UNIQUE (learner_id, course_id, acquired_course_revision_id, enrollment_id),
        ADD CONSTRAINT uq_learning_enrollment_df_origin
          UNIQUE (enrollment_id, direct_free_origin_key);

      CREATE UNIQUE INDEX uq_learning_enrollment_active_df_revision
        ON ${schema}.learning_enrollments (learner_id, acquired_course_revision_id)
        WHERE direct_free_origin_key IS NOT NULL AND status = 'ACTIVE';

      CREATE TABLE ${schema}.learning_direct_free_acquisition_requests (
        learner_id uuid NOT NULL,
        idempotency_key uuid NOT NULL,
        course_id uuid NOT NULL,
        acquired_course_revision_id uuid NOT NULL,
        enrollment_id uuid NOT NULL,
        outcome varchar(16) NOT NULL CHECK (outcome IN ('CREATED', 'ALREADY_ENROLLED')),
        created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
        created_enrollment_id uuid GENERATED ALWAYS AS (
          CASE WHEN outcome = 'CREATED' THEN enrollment_id END
        ) STORED,
        created_origin_key uuid GENERATED ALWAYS AS (
          CASE WHEN outcome = 'CREATED' THEN idempotency_key END
        ) STORED,
        CONSTRAINT pk_learning_df_request PRIMARY KEY (learner_id, idempotency_key),
        CONSTRAINT uq_learning_df_request_created_target
          UNIQUE (learner_id, idempotency_key, created_enrollment_id),
        CONSTRAINT fk_learning_df_request_exact_target
          FOREIGN KEY (learner_id, course_id, acquired_course_revision_id, enrollment_id)
          REFERENCES ${schema}.learning_enrollments
            (learner_id, course_id, acquired_course_revision_id, enrollment_id)
          NOT DEFERRABLE,
        CONSTRAINT fk_learning_df_request_created_origin
          FOREIGN KEY (enrollment_id, created_origin_key)
          REFERENCES ${schema}.learning_enrollments (enrollment_id, direct_free_origin_key)
          MATCH SIMPLE NOT DEFERRABLE
      );

      -- Only paid rows skip the deferred check. A free row must point to its own CREATED result.
      ALTER TABLE ${schema}.learning_enrollments
        ADD CONSTRAINT fk_learning_enrollment_df_created_request
          FOREIGN KEY (learner_id, direct_free_origin_key, enrollment_id)
          REFERENCES ${schema}.learning_direct_free_acquisition_requests
            (learner_id, idempotency_key, created_enrollment_id)
          MATCH SIMPLE DEFERRABLE INITIALLY DEFERRED;

      CREATE FUNCTION ${schema}.learning_df_request_immutable() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'Direct-free acquisition result is immutable' USING ERRCODE = '23514';
      END $$;
      CREATE TRIGGER trg_learning_df_request_immutable
        BEFORE UPDATE OR DELETE ON ${schema}.learning_direct_free_acquisition_requests
        FOR EACH ROW EXECUTE FUNCTION ${schema}.learning_df_request_immutable();

      CREATE FUNCTION ${schema}.learning_df_origin_immutable() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'Direct-free acquisition origin is immutable' USING ERRCODE = '23514';
      END $$;
      CREATE TRIGGER trg_learning_df_origin_immutable
        BEFORE UPDATE OF direct_free_origin_key ON ${schema}.learning_enrollments
        FOR EACH ROW WHEN (OLD.direct_free_origin_key IS DISTINCT FROM NEW.direct_free_origin_key)
        EXECUTE FUNCTION ${schema}.learning_df_origin_immutable();
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    await queryRunner.query(`
      LOCK TABLE ${schema}.learning_enrollments, ${schema}.learning_direct_free_acquisition_requests
        IN ACCESS EXCLUSIVE MODE;
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM ${schema}.learning_direct_free_acquisition_requests)
          OR EXISTS (SELECT 1 FROM ${schema}.learning_enrollments WHERE direct_free_origin_key IS NOT NULL)
        THEN
          RAISE EXCEPTION 'Direct-free acquisition history requires a forward migration';
        END IF;
      END $$;

      ALTER TABLE ${schema}.learning_enrollments
        DROP CONSTRAINT fk_learning_enrollment_df_created_request;
      DROP TABLE ${schema}.learning_direct_free_acquisition_requests;
      DROP FUNCTION ${schema}.learning_df_request_immutable();
      DROP TRIGGER trg_learning_df_origin_immutable ON ${schema}.learning_enrollments;
      DROP FUNCTION ${schema}.learning_df_origin_immutable();
      DROP INDEX ${schema}.uq_learning_enrollment_active_df_revision;
      ALTER TABLE ${schema}.learning_enrollments
        DROP CONSTRAINT uq_learning_enrollment_df_origin,
        DROP CONSTRAINT uq_learning_enrollment_exact_target,
        DROP CONSTRAINT chk_learning_enrollment_acquisition_source,
        DROP CONSTRAINT chk_learning_enrollment_revocation,
        DROP COLUMN direct_free_origin_key,
        ALTER COLUMN captured_order_id SET NOT NULL,
        ALTER COLUMN captured_attempt_reservation_id SET NOT NULL,
        ALTER COLUMN captured_at SET NOT NULL,
        ADD CONSTRAINT chk_learning_enrollment_revocation CHECK (
          (status = 'ACTIVE' AND revocation_source_order_id IS NULL
            AND revocation_source_event_id IS NULL AND revoked_at IS NULL)
          OR (status = 'REVOKED' AND revocation_source_order_id IS NOT NULL
            AND revocation_source_event_id IS NOT NULL AND revoked_at IS NOT NULL)
        );
    `);
  }
}
