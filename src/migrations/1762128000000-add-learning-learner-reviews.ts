import type { MigrationInterface, QueryRunner } from 'typeorm';

import { identityMigrationSchema } from './identity-migration-schema';

export class AddLearningLearnerReviews1762128000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    await queryRunner.query(`
      CREATE TABLE ${schema}.learning_learner_reviews (
        id uuid PRIMARY KEY,
        course_id uuid NOT NULL REFERENCES ${schema}.catalog_courses(id),
        learner_id uuid NOT NULL REFERENCES ${schema}.identity_users(id),
        rating smallint NOT NULL,
        body text,
        created_at timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
        updated_at timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
        CONSTRAINT uq_learning_learner_review_course_learner UNIQUE (course_id, learner_id),
        CONSTRAINT chk_learning_learner_review_rating CHECK (rating BETWEEN 1 AND 5),
        CONSTRAINT chk_learning_learner_review_body
          CHECK (body IS NULL OR char_length(body) BETWEEN 1 AND 2000)
      );
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    // Exclude a concurrent save before checking that rollback can preserve all review history.
    await queryRunner.query(`
      LOCK TABLE ${schema}.learning_learner_reviews IN ACCESS EXCLUSIVE MODE;
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM ${schema}.learning_learner_reviews) THEN
          RAISE EXCEPTION 'Learner review history requires a forward migration';
        END IF;
      END $$;
      DROP TABLE ${schema}.learning_learner_reviews RESTRICT;
    `);
  }
}
