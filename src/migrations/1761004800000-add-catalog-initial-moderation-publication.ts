import { MigrationInterface, QueryRunner } from 'typeorm';

import { identityMigrationSchema } from './identity-migration-schema';

export class AddCatalogInitialModerationPublication1761004800000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    await queryRunner.query(
      `ALTER TABLE ${schema}.catalog_course_revisions
       ADD COLUMN submitted_by_id uuid REFERENCES ${schema}.identity_users(id),
       ADD COLUMN submitted_at timestamptz,
       ADD COLUMN reviewed_by_id uuid REFERENCES ${schema}.identity_users(id),
       ADD COLUMN reviewed_at timestamptz,
       ADD COLUMN resolved_classification varchar(16),
       ADD COLUMN review_reason varchar(5000),
       ADD COLUMN reviewed_source_revision_id uuid,
       ADD COLUMN reviewed_course_version integer,
       ADD CONSTRAINT chk_catalog_revision_review_classification
         CHECK (resolved_classification IS NULL OR resolved_classification IN ('MINOR','ADDITIVE','SUBSTANTIAL')),
       ADD CONSTRAINT chk_catalog_revision_reviewed_course_version
         CHECK (reviewed_course_version IS NULL OR reviewed_course_version >= 0)`,
    );
    await queryRunner.query(
      `CREATE TABLE ${schema}.catalog_course_publication_history (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        course_id uuid NOT NULL REFERENCES ${schema}.catalog_courses(id),
        published_revision_id uuid NOT NULL,
        previous_published_revision_id uuid,
        published_by_id uuid NOT NULL REFERENCES ${schema}.identity_users(id),
        course_version integer NOT NULL CHECK (course_version > 0),
        published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT fk_catalog_publication_history_published_revision_same_course
          FOREIGN KEY (course_id, published_revision_id)
          REFERENCES ${schema}.catalog_course_revisions(course_id, id),
        CONSTRAINT fk_catalog_publication_history_previous_revision_same_course
          FOREIGN KEY (course_id, previous_published_revision_id)
          REFERENCES ${schema}.catalog_course_revisions(course_id, id)
      )`,
    );
    await queryRunner.query(
      `CREATE OR REPLACE FUNCTION ${schema}.catalog_course_publication_history_immutable_guard()
       RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         RAISE EXCEPTION 'catalog course publication history is immutable';
       END $$`,
    );
    await queryRunner.query(
      `CREATE TRIGGER trg_catalog_course_publication_history_immutable
       BEFORE UPDATE OR DELETE ON ${schema}.catalog_course_publication_history
       FOR EACH ROW EXECUTE FUNCTION ${schema}.catalog_course_publication_history_immutable_guard()`,
    );
  }

  public async down(): Promise<void> {
    throw new Error('Catalog migrations are forward-only.');
  }
}
