import { MigrationInterface, QueryRunner } from 'typeorm';

import { identityMigrationSchema } from './identity-migration-schema';

export class AddCatalogMediaBindingSeals1761955200000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    await queryRunner.query(`
      CREATE TABLE ${schema}.catalog_media_binding_seals (
        catalog_snapshot_id uuid PRIMARY KEY
          REFERENCES ${schema}.catalog_course_revision_membership_seals (course_revision_id),
        membership_count integer NOT NULL CHECK (membership_count >= 0),
        binding_count integer NOT NULL CHECK (binding_count >= 0),
        absence_count integer NOT NULL CHECK (absence_count >= 0),
        CONSTRAINT chk_catalog_media_seal_complete
          CHECK (binding_count::bigint + absence_count = membership_count)
      );

      CREATE TABLE ${schema}.catalog_media_bindings (
        catalog_snapshot_id uuid NOT NULL,
        stable_lesson_id uuid NOT NULL,
        content_provenance_id varchar(512) COLLATE "C" NOT NULL,
        content_ref varchar(512) NOT NULL CHECK (char_length(content_ref) > 0),
        lesson_content_version bigint NOT NULL CHECK (
          lesson_content_version BETWEEN 0 AND 9007199254740991
        ),
        content_kind varchar(5) NOT NULL CHECK (content_kind IN ('VIDEO', 'PDF', 'TEXT')),
        CONSTRAINT pk_catalog_media_binding PRIMARY KEY (catalog_snapshot_id, stable_lesson_id),
        CONSTRAINT fk_catalog_media_binding_membership FOREIGN KEY (catalog_snapshot_id, stable_lesson_id)
          REFERENCES ${schema}.catalog_course_revision_lessons (course_revision_id, stable_lesson_id),
        CONSTRAINT fk_catalog_media_binding_seal FOREIGN KEY (catalog_snapshot_id)
          REFERENCES ${schema}.catalog_media_binding_seals (catalog_snapshot_id)
          DEFERRABLE INITIALLY DEFERRED
      )
    `);

    await queryRunner.query(`
      CREATE FUNCTION ${schema}.catalog_media_binding_check_member() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM ${schema}.catalog_course_revision_lessons lesson
           WHERE lesson.course_revision_id = NEW.catalog_snapshot_id
             AND lesson.stable_lesson_id = NEW.stable_lesson_id
             AND lesson.content_provenance_id COLLATE "C" = NEW.content_provenance_id
             AND (lesson.media_source_kind IS NULL OR lesson.media_source_kind = NEW.content_kind)
        ) THEN
          RAISE EXCEPTION 'Catalog Media binding must match the authored lesson' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END;
      $$;

      CREATE TRIGGER trg_catalog_media_binding_check_member
        BEFORE INSERT ON ${schema}.catalog_media_bindings
        FOR EACH ROW EXECUTE FUNCTION ${schema}.catalog_media_binding_check_member();

      CREATE FUNCTION ${schema}.catalog_media_seal_check_members() RETURNS trigger
      LANGUAGE plpgsql AS $$
      DECLARE
        total_members bigint;
        required_bindings bigint;
        recorded_bindings bigint;
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM ${schema}.catalog_course_revisions revision
          JOIN ${schema}.catalog_course_publication_history history
            ON history.published_revision_id = revision.id AND history.course_id = revision.course_id
          WHERE revision.id = NEW.catalog_snapshot_id AND revision.lifecycle = 'ACCEPTED'
        ) THEN
          RAISE EXCEPTION 'Catalog Media seal requires a published accepted revision' USING ERRCODE = '23514';
        END IF;

        SELECT count(*), count(content_provenance_id) INTO total_members, required_bindings
          FROM ${schema}.catalog_course_revision_lessons WHERE course_revision_id = NEW.catalog_snapshot_id;
        SELECT count(*) INTO recorded_bindings
          FROM ${schema}.catalog_media_bindings WHERE catalog_snapshot_id = NEW.catalog_snapshot_id;

        -- Once sealed, every eligible binding key is occupied and additional inserts cannot match a lesson.
        IF NEW.membership_count <> total_members
          OR NEW.binding_count <> required_bindings
          OR NEW.binding_count <> recorded_bindings THEN
          RAISE EXCEPTION 'Catalog Media seal must cover its complete membership' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END;
      $$;

      CREATE TRIGGER trg_catalog_media_seal_check_members
        BEFORE INSERT ON ${schema}.catalog_media_binding_seals
        FOR EACH ROW EXECUTE FUNCTION ${schema}.catalog_media_seal_check_members();

      CREATE FUNCTION ${schema}.catalog_media_binding_immutable() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'Catalog Media bindings and seals are immutable' USING ERRCODE = '23514';
      END;
      $$;

      CREATE TRIGGER trg_catalog_media_binding_immutable
        BEFORE UPDATE OR DELETE ON ${schema}.catalog_media_bindings
        FOR EACH ROW EXECUTE FUNCTION ${schema}.catalog_media_binding_immutable();

      CREATE TRIGGER trg_catalog_media_binding_seal_immutable
        BEFORE UPDATE OR DELETE ON ${schema}.catalog_media_binding_seals
        FOR EACH ROW EXECUTE FUNCTION ${schema}.catalog_media_binding_immutable()
    `);
  }

  public async down(): Promise<void> {
    throw new Error('Catalog migrations are forward-only.');
  }
}
