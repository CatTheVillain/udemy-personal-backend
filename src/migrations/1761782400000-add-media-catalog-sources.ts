import { MigrationInterface, QueryRunner } from 'typeorm';

import { identityMigrationSchema } from './identity-migration-schema';

export class AddMediaCatalogSources1761782400000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    await queryRunner.query(`
      ALTER TABLE ${schema}.catalog_course_revision_lessons
        ADD COLUMN media_source_kind varchar(5),
        ADD CONSTRAINT chk_catalog_lesson_media_source CHECK (
          media_source_kind IS NULL OR
          (media_source_kind IN ('VIDEO', 'PDF', 'TEXT') AND
           content_provenance_id IS NOT NULL AND char_length(content_provenance_id) > 0)
        ),
        ADD CONSTRAINT uq_catalog_exact_media_source
          UNIQUE (course_revision_id, stable_lesson_id, content_provenance_id, media_source_kind)
    `);
    await queryRunner.query(`
      CREATE TABLE ${schema}.media_source_associations (
        id uuid PRIMARY KEY,
        course_id uuid NOT NULL,
        course_revision_id uuid NOT NULL,
        stable_lesson_id uuid NOT NULL,
        content_provenance_id varchar(512) COLLATE "C" NOT NULL,
        content_kind varchar(5) NOT NULL,
        content_ref varchar(512) NOT NULL UNIQUE,
        binding_version bigint NOT NULL,
        text_document jsonb,
        CONSTRAINT fk_media_source_course_revision FOREIGN KEY (course_id, course_revision_id)
          REFERENCES ${schema}.catalog_course_revisions (course_id, id),
        CONSTRAINT fk_media_source_exact_lesson FOREIGN KEY
          (course_revision_id, stable_lesson_id, content_provenance_id, content_kind)
          REFERENCES ${schema}.catalog_course_revision_lessons
            (course_revision_id, stable_lesson_id, content_provenance_id, media_source_kind),
        CONSTRAINT uq_media_source_exact_lesson UNIQUE (course_revision_id, stable_lesson_id),
        CONSTRAINT uq_media_source_kind UNIQUE (id, content_kind),
        CONSTRAINT uq_media_source_binding_version UNIQUE (course_id, stable_lesson_id, binding_version),
        CONSTRAINT chk_media_source_binding_version CHECK (binding_version BETWEEN 0 AND 9007199254740991),
        CONSTRAINT chk_media_source_content_ref CHECK (char_length(content_ref) > 0),
        CONSTRAINT chk_media_source_content CHECK (
          (content_kind = 'TEXT' AND text_document IS NOT NULL AND jsonb_typeof(text_document) = 'object' AND
           jsonb_typeof(text_document->'blocks') = 'array' AND
           jsonb_path_exists(text_document, '$.blocks[0]')) OR
          (content_kind IN ('VIDEO', 'PDF') AND text_document IS NULL)
        )
      )
    `);
    await queryRunner.query(`
      CREATE FUNCTION ${schema}.media_source_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'Immutable Media source association' USING ERRCODE = '23514';
      END;
      $$;
      CREATE TRIGGER trg_media_source_immutable
        BEFORE UPDATE OR DELETE ON ${schema}.media_source_associations
        FOR EACH ROW EXECUTE FUNCTION ${schema}.media_source_immutable()
    `);
    await queryRunner.query(`
      CREATE TABLE ${schema}.media_file_operations (
        id uuid PRIMARY KEY,
        association_id uuid NOT NULL UNIQUE,
        content_kind varchar(5) NOT NULL,
        locator varchar(128) COLLATE "C" NOT NULL UNIQUE,
        generation_id uuid NOT NULL UNIQUE,
        object_key_suffix varchar(32) NOT NULL UNIQUE,
        storage_marker varchar(64) NOT NULL UNIQUE,
        expected_sha256 varchar(64) NOT NULL,
        expected_byte_length integer NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        state varchar(7) NOT NULL,
        verified_at timestamptz,
        CONSTRAINT fk_media_operation_association FOREIGN KEY (association_id, content_kind)
          REFERENCES ${schema}.media_source_associations (id, content_kind),
        CONSTRAINT chk_media_operation_locator CHECK (locator ~ '^[a-zA-Z0-9_-]{1,128}$'),
        CONSTRAINT chk_media_operation_marker CHECK (storage_marker ~ '^[0-9a-f]{32}$'),
        CONSTRAINT chk_media_operation_key CHECK (object_key_suffix ~ '^[0-9a-f]{32}$'),
        CONSTRAINT chk_media_operation_checksum CHECK (expected_sha256 ~ '^[0-9a-f]{64}$'),
        CONSTRAINT chk_media_operation_format_length CHECK (
          expected_byte_length > 0 AND
          ((content_kind = 'VIDEO' AND expected_byte_length <= 268435456) OR
           (content_kind = 'PDF' AND expected_byte_length <= 26214400))
        ),
        CONSTRAINT chk_media_operation_state CHECK (
          (state IN ('PENDING', 'FAILED') AND verified_at IS NULL) OR
          (state = 'READY' AND verified_at >= created_at AND verified_at IS NOT NULL)
        )
      )
    `);
    await queryRunner.query(`
      CREATE FUNCTION ${schema}.media_file_operation_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          RAISE EXCEPTION 'Immutable Media file operation' USING ERRCODE = '23514';
        END IF;
        IF ROW(NEW.id, NEW.association_id, NEW.content_kind, NEW.locator, NEW.generation_id,
               NEW.object_key_suffix, NEW.storage_marker, NEW.expected_sha256, NEW.expected_byte_length, NEW.created_at)
           IS DISTINCT FROM
           ROW(OLD.id, OLD.association_id, OLD.content_kind, OLD.locator, OLD.generation_id,
               OLD.object_key_suffix, OLD.storage_marker, OLD.expected_sha256, OLD.expected_byte_length, OLD.created_at)
           OR (OLD.state = 'READY' AND ROW(NEW.state, NEW.verified_at) IS DISTINCT FROM ROW(OLD.state, OLD.verified_at)) THEN
          RAISE EXCEPTION 'Immutable Media file operation identity or readiness' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER trg_media_file_operation_immutable
        BEFORE UPDATE OR DELETE ON ${schema}.media_file_operations
        FOR EACH ROW EXECUTE FUNCTION ${schema}.media_file_operation_immutable()
    `);
  }

  public async down(): Promise<void> {
    throw new Error('Media source migrations are forward-only.');
  }
}
