import { MigrationInterface, QueryRunner } from 'typeorm';

import { identityMigrationSchema } from './identity-migration-schema';

/** Adds a learner-owned, entitlement-independent organization state to enrollments. */
export class AddLearningEnrollmentOrganization1762387200000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    await queryRunner.query(`
      ALTER TABLE ${schema}.learning_enrollments
        ADD COLUMN archived_at timestamptz(3),
        ADD COLUMN organization_version bigint NOT NULL DEFAULT 0,
        ADD CONSTRAINT chk_learning_enrollment_organization_version
          CHECK (organization_version >= 0),
        ADD CONSTRAINT chk_learning_enrollment_archived_at
          CHECK (archived_at IS NULL OR isfinite(archived_at));

      CREATE INDEX idx_learning_enrollment_active_history
        ON ${schema}.learning_enrollments (learner_id, updated_at DESC, enrollment_id DESC)
        WHERE archived_at IS NULL;
      CREATE INDEX idx_learning_enrollment_archived_history
        ON ${schema}.learning_enrollments (learner_id, archived_at DESC, enrollment_id DESC)
        WHERE archived_at IS NOT NULL;
    `);
  }

  public async down(): Promise<void> {
    throw new Error('Learning enrollment organization migration is forward-only.');
  }
}
