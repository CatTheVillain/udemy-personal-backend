import { MigrationInterface, QueryRunner } from 'typeorm';

import { identityMigrationSchema } from './identity-migration-schema';

/** Adds the Catalog producer receipt without altering published history or existing CMB seals. */
export class AddCatalogMediaBindingPreparationReceipts1762300800000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    await queryRunner.query(`
      CREATE TABLE ${schema}.catalog_media_binding_preparation_receipts (
        catalog_snapshot_id uuid PRIMARY KEY,
        course_id uuid NOT NULL,
        publication_history_id uuid NOT NULL
          REFERENCES ${schema}.catalog_course_publication_history (id),
        state varchar(24) NOT NULL DEFAULT 'PENDING',
        last_outcome varchar(24),
        attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        next_attempt_at timestamptz DEFAULT clock_timestamp(),
        completed_at timestamptz,
        abi_version varchar(32),
        facts_digest varchar(64),
        membership_count integer,
        binding_count integer,
        absence_count integer,
        CONSTRAINT chk_catalog_media_prep_state CHECK ((
          CASE state
            WHEN 'PENDING' THEN attempts = 0 AND last_outcome IS NULL AND isfinite(next_attempt_at)
            WHEN 'RETRY_NOT_READY' THEN attempts > 0 AND last_outcome = 'NOT_READY' AND isfinite(next_attempt_at)
            WHEN 'RETRY_UNAVAILABLE' THEN attempts > 0 AND last_outcome = 'UNAVAILABLE' AND isfinite(next_attempt_at)
            WHEN 'INTEGRITY_UNAVAILABLE' THEN attempts > 0 AND last_outcome = state AND next_attempt_at IS NULL
            WHEN 'COMPLETE' THEN attempts > 0 AND last_outcome = state AND next_attempt_at IS NULL
            ELSE false
          END
        ) IS TRUE),
        CONSTRAINT chk_catalog_media_prep_facts CHECK ((
          CASE WHEN state = 'COMPLETE' THEN
            isfinite(completed_at) AND abi_version = 'CMB-P7-PREP/v1'
              AND facts_digest COLLATE "C" ~ '^[0-9a-f]{64}$'
              AND membership_count > 0 AND binding_count >= 0 AND absence_count >= 0
              AND binding_count::bigint + absence_count = membership_count
          ELSE
            completed_at IS NULL AND abi_version IS NULL AND facts_digest IS NULL
              AND membership_count IS NULL AND binding_count IS NULL AND absence_count IS NULL
          END
        ) IS TRUE)
      );

      CREATE INDEX idx_catalog_media_prep_history_scan
        ON ${schema}.catalog_course_publication_history (published_at, id)
        WHERE transition_kind = 'LATER_PUBLICATION';
      CREATE INDEX idx_catalog_media_prep_history_origin
        ON ${schema}.catalog_course_publication_history (published_revision_id, course_id, course_version)
        WHERE transition_kind = 'LATER_PUBLICATION';
      CREATE INDEX idx_catalog_media_prep_due
        ON ${schema}.catalog_media_binding_preparation_receipts (next_attempt_at, catalog_snapshot_id)
        WHERE state IN ('PENDING', 'RETRY_NOT_READY', 'RETRY_UNAVAILABLE');
    `);
    await queryRunner.query(`
      CREATE FUNCTION ${schema}.catalog_media_prep_guard() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          RAISE EXCEPTION 'Catalog Media preparation receipts are durable' USING ERRCODE = '23514';
        END IF;
        IF TG_OP = 'INSERT' THEN
          -- Only the immutable history id needs an FK. Its exact Course and revision are already FK-bound.
          IF NEW.state <> 'PENDING' OR NOT EXISTS (
            SELECT 1
              FROM ${schema}.catalog_course_publication_history history
              JOIN ${schema}.catalog_course_revisions revision
                ON (revision.id, revision.course_id) = (history.published_revision_id, history.course_id)
             WHERE history.id = NEW.publication_history_id AND history.course_id = NEW.course_id
               AND history.published_revision_id = NEW.catalog_snapshot_id
               AND history.transition_kind = 'LATER_PUBLICATION'
               AND revision.lifecycle = 'ACCEPTED' AND revision.kind = 'MINOR'
               AND NOT EXISTS (
                 SELECT 1 FROM ${schema}.catalog_course_publication_history prior
                  WHERE prior.published_revision_id = history.published_revision_id
                    AND prior.course_id = history.course_id
                    AND prior.transition_kind = 'LATER_PUBLICATION'
                    AND prior.course_version < history.course_version
               )
          ) THEN
            RAISE EXCEPTION 'Catalog Media preparation requires the original accepted MINOR publication' USING ERRCODE = '23514';
          END IF;
          RETURN NEW;
        END IF;

        IF OLD.state IN ('COMPLETE', 'INTEGRITY_UNAVAILABLE')
          OR (OLD.catalog_snapshot_id, OLD.course_id, OLD.publication_history_id)
             IS DISTINCT FROM (NEW.catalog_snapshot_id, NEW.course_id, NEW.publication_history_id)
          OR NEW.attempts < OLD.attempts
          OR (OLD.state <> NEW.state AND NEW.attempts <> OLD.attempts + 1)
        THEN
          RAISE EXCEPTION 'Catalog Media preparation receipt transition is invalid' USING ERRCODE = '23514';
        END IF;

        IF NEW.state = 'COMPLETE' AND NOT EXISTS (
          SELECT 1 FROM ${schema}.catalog_media_binding_seals seal
           WHERE seal.catalog_snapshot_id = NEW.catalog_snapshot_id
             AND (seal.membership_count, seal.binding_count, seal.absence_count) =
                 (NEW.membership_count, NEW.binding_count, NEW.absence_count)
        ) THEN
          RAISE EXCEPTION 'Catalog Media preparation completion requires matching seal counts' USING ERRCODE = '23514';
        END IF;

        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER trg_catalog_media_prep_guard
        BEFORE INSERT OR UPDATE OR DELETE ON ${schema}.catalog_media_binding_preparation_receipts
        FOR EACH ROW EXECUTE FUNCTION ${schema}.catalog_media_prep_guard();
    `);
  }

  public async down(): Promise<void> {
    throw new Error('Catalog migrations are forward-only.');
  }
}
