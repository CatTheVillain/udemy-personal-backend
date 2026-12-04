import { MigrationInterface, QueryRunner } from 'typeorm';

import { identityMigrationSchema } from './identity-migration-schema';

export class AddCatalogPublicVisibility1761177600000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    await queryRunner.query(
      `CREATE TABLE ${schema}.catalog_course_public_visibility_events (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        course_id uuid NOT NULL REFERENCES ${schema}.catalog_courses(id),
        actor_id uuid NOT NULL REFERENCES ${schema}.identity_users(id),
        action varchar(32) NOT NULL CHECK (action IN ('UNLIST','RELIST','RESTRICT_WHOLE_COURSE','RESTRICT_AFFECTED_LESSONS','RESTORE_RESTRICTION')),
        before_listing_state varchar(16) NOT NULL CHECK (before_listing_state IN ('LISTED','UNLISTED')),
        before_listing_reason varchar(16) NOT NULL CHECK (before_listing_reason IN ('NONE','OUTDATED')),
        before_restriction_scope varchar(24) NOT NULL CHECK (before_restriction_scope IN ('NONE','WHOLE_COURSE','AFFECTED_LESSONS')),
        before_restriction_reason varchar(32) NOT NULL CHECK (before_restriction_reason IN ('NONE','SIGNIFICANT_ERROR','DANGEROUS_OR_RIGHTS')),
        after_listing_state varchar(16) NOT NULL CHECK (after_listing_state IN ('LISTED','UNLISTED')),
        after_listing_reason varchar(16) NOT NULL CHECK (after_listing_reason IN ('NONE','OUTDATED')),
        after_restriction_scope varchar(24) NOT NULL CHECK (after_restriction_scope IN ('NONE','WHOLE_COURSE','AFFECTED_LESSONS')),
        after_restriction_reason varchar(32) NOT NULL CHECK (after_restriction_reason IN ('NONE','SIGNIFICANT_ERROR','DANGEROUS_OR_RIGHTS')),
        expected_course_version integer NOT NULL CHECK (expected_course_version >= 0),
        resulting_course_version integer NOT NULL
          CHECK (resulting_course_version = expected_course_version + 1),
        affected_lesson_count integer NOT NULL DEFAULT 0 CHECK (affected_lesson_count >= 0),
        restriction_reason varchar(32) CHECK (restriction_reason IS NULL OR restriction_reason IN ('SIGNIFICANT_ERROR','DANGEROUS_OR_RIGHTS')),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )`,
    );
    await queryRunner.query(
      `CREATE TABLE ${schema}.catalog_course_public_visibility_event_affected_lessons (
        event_id uuid NOT NULL REFERENCES ${schema}.catalog_course_public_visibility_events(id),
        stable_lesson_id uuid NOT NULL,
        PRIMARY KEY (event_id, stable_lesson_id)
      )`,
    );
    await queryRunner.query(
      `ALTER TABLE ${schema}.catalog_course_public_visibility_events
       ADD CONSTRAINT uq_catalog_visibility_event_course_id_id UNIQUE (course_id, id)`,
    );
    await queryRunner.query(
      `ALTER TABLE ${schema}.catalog_course_public_listings
       ADD CONSTRAINT uq_catalog_public_listing_course_history UNIQUE (course_id, publication_history_id)`,
    );
    await queryRunner.query(
      `CREATE TABLE ${schema}.catalog_course_public_visibility_states (
        course_id uuid PRIMARY KEY REFERENCES ${schema}.catalog_courses(id),
        listing_state varchar(16) NOT NULL CHECK (listing_state IN ('LISTED','UNLISTED')),
        listing_reason varchar(16) NOT NULL CHECK (listing_reason IN ('NONE','OUTDATED')),
        restriction_scope varchar(24) NOT NULL CHECK (restriction_scope IN ('NONE','WHOLE_COURSE','AFFECTED_LESSONS')),
        restriction_reason varchar(32) NOT NULL CHECK (restriction_reason IN ('NONE','SIGNIFICANT_ERROR','DANGEROUS_OR_RIGHTS')),
        course_version integer NOT NULL CHECK (course_version >= 0),
        current_event_id uuid,
        marker_history_id uuid,
        source_kind varchar(24) NOT NULL CHECK (source_kind IN ('INITIAL_MARKER','MODERATION_EVENT')),
        CONSTRAINT chk_catalog_visibility_listing_reason CHECK (
          (listing_state = 'LISTED' AND listing_reason = 'NONE')
          OR (listing_state = 'UNLISTED' AND listing_reason = 'OUTDATED')
        ),
        CONSTRAINT chk_catalog_visibility_restriction CHECK (
          (restriction_scope = 'NONE' AND restriction_reason = 'NONE')
          OR (restriction_scope <> 'NONE' AND restriction_reason <> 'NONE')
        ),
        CONSTRAINT chk_catalog_visibility_provenance CHECK (
          (source_kind = 'INITIAL_MARKER' AND marker_history_id IS NOT NULL AND current_event_id IS NULL)
          OR (source_kind = 'MODERATION_EVENT' AND current_event_id IS NOT NULL AND marker_history_id IS NULL)
        ),
        CONSTRAINT fk_catalog_visibility_marker_same_course FOREIGN KEY (course_id, marker_history_id)
          REFERENCES ${schema}.catalog_course_public_listings(course_id, publication_history_id),
        CONSTRAINT fk_catalog_visibility_event_same_course FOREIGN KEY (course_id, current_event_id)
          REFERENCES ${schema}.catalog_course_public_visibility_events(course_id, id)
      )`,
    );
    await queryRunner.query(
      `CREATE OR REPLACE FUNCTION ${schema}.catalog_visibility_immutable_guard()
       RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
         RAISE EXCEPTION 'catalog visibility history is immutable';
       END $$`,
    );
    await queryRunner.query(
      `CREATE OR REPLACE FUNCTION ${schema}.catalog_visibility_event_snapshot_assert(event_id_value uuid)
       RETURNS void LANGUAGE plpgsql AS $$
       DECLARE expected_count integer;
       DECLARE actual_count integer;
       DECLARE scope_value varchar;
       BEGIN
         SELECT affected_lesson_count, after_restriction_scope
           INTO expected_count, scope_value
           FROM ${schema}.catalog_course_public_visibility_events
          WHERE id = event_id_value;
         SELECT count(*) INTO actual_count
           FROM ${schema}.catalog_course_public_visibility_event_affected_lessons
          WHERE event_id = event_id_value;
         IF actual_count <> expected_count
            OR (scope_value = 'AFFECTED_LESSONS' AND expected_count = 0)
            OR (scope_value <> 'AFFECTED_LESSONS' AND expected_count <> 0) THEN
           RAISE EXCEPTION 'catalog visibility event snapshot is incomplete'
             USING ERRCODE = '23514';
         END IF;
       END $$`,
    );
    await queryRunner.query(
      `CREATE OR REPLACE FUNCTION ${schema}.catalog_visibility_event_snapshot_guard()
       RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         PERFORM ${schema}.catalog_visibility_event_snapshot_assert(NEW.id);
         RETURN NULL;
       END $$`,
    );
    await queryRunner.query(
      `CREATE OR REPLACE FUNCTION ${schema}.catalog_visibility_event_member_snapshot_guard()
       RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         PERFORM ${schema}.catalog_visibility_event_snapshot_assert(NEW.event_id);
         RETURN NULL;
       END $$`,
    );
    await queryRunner.query(
      `CREATE TRIGGER trg_catalog_visibility_event_immutable BEFORE UPDATE OR DELETE
       ON ${schema}.catalog_course_public_visibility_events FOR EACH ROW
       EXECUTE FUNCTION ${schema}.catalog_visibility_immutable_guard()`,
    );
    await queryRunner.query(
      `CREATE TRIGGER trg_catalog_visibility_event_member_immutable BEFORE UPDATE OR DELETE
       ON ${schema}.catalog_course_public_visibility_event_affected_lessons FOR EACH ROW
       EXECUTE FUNCTION ${schema}.catalog_visibility_immutable_guard()`,
    );
    await queryRunner.query(
      `CREATE CONSTRAINT TRIGGER trg_catalog_visibility_event_snapshot
       AFTER INSERT ON ${schema}.catalog_course_public_visibility_events
       DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
       EXECUTE FUNCTION ${schema}.catalog_visibility_event_snapshot_guard()`,
    );
    await queryRunner.query(
      `CREATE CONSTRAINT TRIGGER trg_catalog_visibility_event_member_snapshot
       AFTER INSERT ON ${schema}.catalog_course_public_visibility_event_affected_lessons
       DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
       EXECUTE FUNCTION ${schema}.catalog_visibility_event_member_snapshot_guard()`,
    );
    await queryRunner.query(
      `CREATE TRIGGER trg_catalog_public_listing_immutable BEFORE UPDATE OR DELETE
       ON ${schema}.catalog_course_public_listings FOR EACH ROW
       EXECUTE FUNCTION ${schema}.catalog_visibility_immutable_guard()`,
    );
    await queryRunner.query(
      `INSERT INTO ${schema}.catalog_course_public_visibility_states (
        course_id, listing_state, listing_reason, restriction_scope, restriction_reason,
        marker_history_id, source_kind, course_version
      )
      SELECT listing.course_id, 'LISTED', 'NONE', 'NONE', 'NONE',
             listing.publication_history_id, 'INITIAL_MARKER', course.course_version
      FROM ${schema}.catalog_course_public_listings listing
      JOIN ${schema}.catalog_courses course ON course.id = listing.course_id`,
    );
  }

  public async down(): Promise<void> {
    throw new Error('Catalog migrations are forward-only.');
  }
}
