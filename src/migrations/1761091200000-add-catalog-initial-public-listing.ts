import { MigrationInterface, QueryRunner } from 'typeorm';

import { identityMigrationSchema } from './identity-migration-schema';

export class AddCatalogInitialPublicListing1761091200000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    await queryRunner.query(
      `ALTER TABLE ${schema}.catalog_course_publication_history
       ADD CONSTRAINT uq_catalog_publication_history_course_id_id UNIQUE (course_id, id)`,
    );
    await queryRunner.query(
      `CREATE TABLE ${schema}.catalog_course_public_listings (
        course_id uuid PRIMARY KEY REFERENCES ${schema}.catalog_courses(id),
        publication_history_id uuid NOT NULL,
        CONSTRAINT fk_catalog_public_listing_history_same_course
          FOREIGN KEY (course_id, publication_history_id)
          REFERENCES ${schema}.catalog_course_publication_history(course_id, id)
      )`,
    );
  }

  public async down(): Promise<void> {
    throw new Error('Catalog migrations are forward-only.');
  }
}
