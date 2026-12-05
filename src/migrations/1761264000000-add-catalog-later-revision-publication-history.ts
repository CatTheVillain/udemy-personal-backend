import { MigrationInterface, QueryRunner } from 'typeorm';

import { identityMigrationSchema } from './identity-migration-schema';

/** Adds source-bound later revisions without changing historical initial rows. */
export class AddCatalogLaterRevisionPublicationHistory1761264000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    const inconsistentHistory = await queryRunner.query(
      `SELECT course_id
       FROM ${schema}.catalog_course_publication_history
       GROUP BY course_id, course_version HAVING count(*) > 1`,
    );
    if (inconsistentHistory.length > 0) {
      throw new Error('Catalog publication history has duplicate course-version selections.');
    }
    const inconsistentPointers = await queryRunner.query(
      `SELECT course.id
       FROM ${schema}.catalog_courses course
       LEFT JOIN ${schema}.catalog_course_revisions revision
         ON revision.id = course.current_published_revision_id AND revision.course_id = course.id
       WHERE course.current_published_revision_id IS NOT NULL AND revision.id IS NULL`,
    );
    if (inconsistentPointers.length > 0) {
      throw new Error('Catalog current published revision has inconsistent provenance.');
    }
    const inconsistentSelections = await queryRunner.query(
      `SELECT course.id
       FROM ${schema}.catalog_courses course
       LEFT JOIN LATERAL (
         SELECT history.published_revision_id, history.course_version
         FROM ${schema}.catalog_course_publication_history history
         WHERE history.course_id = course.id
         ORDER BY history.course_version DESC
         LIMIT 1
       ) latest ON TRUE
       WHERE course.current_published_revision_id IS NOT NULL
         AND (latest.published_revision_id IS NULL
           OR latest.published_revision_id <> course.current_published_revision_id
           OR latest.course_version > course.course_version)`,
    );
    if (inconsistentSelections.length > 0) {
      throw new Error('Catalog current selection history is inconsistent or future-dated.');
    }
    const inconsistentVisibility = await queryRunner.query(
      `SELECT course.id
       FROM ${schema}.catalog_courses course
       LEFT JOIN ${schema}.catalog_course_public_visibility_states state ON state.course_id = course.id
       LEFT JOIN ${schema}.catalog_course_public_visibility_events event ON event.course_id = course.id
       WHERE (state.course_version IS NOT NULL AND state.course_version > course.course_version)
          OR (event.resulting_course_version IS NOT NULL AND event.resulting_course_version > course.course_version)`,
    );
    if (inconsistentVisibility.length > 0) {
      throw new Error('Catalog visibility provenance has a future course version.');
    }
    await queryRunner.query(
      `ALTER TABLE ${schema}.catalog_course_revisions
       DROP CONSTRAINT IF EXISTS catalog_course_revisions_kind_check,
       DROP CONSTRAINT IF EXISTS catalog_course_revisions_initial_generation_check,
       ALTER COLUMN initial_generation DROP NOT NULL,
       ADD COLUMN source_revision_id uuid,
       ADD COLUMN base_course_version integer,
       ADD COLUMN minor_lineage_root_revision_id uuid,
       ADD CONSTRAINT fk_catalog_revision_source_same_course FOREIGN KEY (course_id, source_revision_id)
         REFERENCES ${schema}.catalog_course_revisions(course_id, id),
       ADD CONSTRAINT fk_catalog_revision_minor_root_same_course FOREIGN KEY (course_id, minor_lineage_root_revision_id)
         REFERENCES ${schema}.catalog_course_revisions(course_id, id),
       ADD CONSTRAINT chk_catalog_revision_kind CHECK (kind IN ('INITIAL','PENDING_LATER','MINOR','ADDITIVE','SUBSTANTIAL')),
       ADD CONSTRAINT chk_catalog_revision_initial_shape CHECK (
         (kind = 'INITIAL' AND initial_generation IS NOT NULL AND initial_generation > 0 AND source_revision_id IS NULL AND base_course_version IS NULL AND minor_lineage_root_revision_id IS NULL)
         OR (kind <> 'INITIAL' AND initial_generation IS NULL AND source_revision_id IS NOT NULL AND base_course_version IS NOT NULL AND base_course_version >= 0 AND minor_lineage_root_revision_id IS NOT NULL)
       )`,
    );
    await queryRunner.query(
      `ALTER TABLE ${schema}.catalog_course_publication_history
       ADD COLUMN transition_kind varchar(32) NOT NULL DEFAULT 'FIRST_PUBLICATION'
         CHECK (transition_kind IN ('FIRST_PUBLICATION','LATER_PUBLICATION','ROLLBACK')),
       ADD COLUMN transition_reason varchar(5000),
       ADD COLUMN rollback_source_revision_id uuid,
       ADD CONSTRAINT fk_catalog_publication_rollback_source_same_course
         FOREIGN KEY (course_id, rollback_source_revision_id)
         REFERENCES ${schema}.catalog_course_revisions(course_id, id),
       ADD CONSTRAINT chk_catalog_publication_transition_shape CHECK (
         (transition_kind = 'FIRST_PUBLICATION'
           AND previous_published_revision_id IS NULL
           AND rollback_source_revision_id IS NULL
           AND transition_reason IS NULL)
         OR (transition_kind = 'LATER_PUBLICATION'
           AND previous_published_revision_id IS NOT NULL
           AND rollback_source_revision_id IS NULL
           AND transition_reason IS NULL)
         OR (transition_kind = 'ROLLBACK'
           AND previous_published_revision_id IS NOT NULL
           AND rollback_source_revision_id IS NOT NULL)
       ),
       ADD CONSTRAINT uq_catalog_publication_selection_version UNIQUE (course_id, course_version)`,
    );
    await queryRunner.query(
      `ALTER TABLE ${schema}.catalog_course_public_visibility_events
       ADD CONSTRAINT uq_catalog_visibility_event_course_version UNIQUE (course_id, resulting_course_version)`,
    );
    await queryRunner.query(
      `CREATE OR REPLACE FUNCTION ${schema}.catalog_course_publication_history_transition_guard()
       RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF NOT EXISTS (
           SELECT 1 FROM ${schema}.catalog_courses course
           WHERE course.id = NEW.course_id
             AND course.current_published_revision_id = NEW.published_revision_id
             AND course.course_version = NEW.course_version
         ) THEN RAISE EXCEPTION 'catalog publication selection is not current'; END IF;
         IF NEW.transition_kind = 'FIRST_PUBLICATION' AND NOT EXISTS (
           SELECT 1 FROM ${schema}.catalog_course_revisions revision
           WHERE revision.id = NEW.published_revision_id
             AND revision.course_id = NEW.course_id AND revision.kind = 'INITIAL'
         ) THEN RAISE EXCEPTION 'catalog first publication must select INITIAL'; END IF;
         IF NEW.transition_kind = 'LATER_PUBLICATION' AND NOT EXISTS (
           SELECT 1 FROM ${schema}.catalog_course_revisions revision
           WHERE revision.id = NEW.published_revision_id
             AND revision.course_id = NEW.course_id
             AND revision.source_revision_id = NEW.previous_published_revision_id
         ) THEN RAISE EXCEPTION 'catalog later publication source is inconsistent'; END IF;
         IF NEW.transition_kind = 'ROLLBACK' AND NOT EXISTS (
           SELECT 1 FROM ${schema}.catalog_course_revisions correction
           WHERE correction.id = NEW.previous_published_revision_id
             AND correction.course_id = NEW.course_id
             AND correction.kind = 'MINOR'
             AND correction.source_revision_id = NEW.published_revision_id
             AND NEW.rollback_source_revision_id = correction.id
         ) THEN RAISE EXCEPTION 'catalog rollback selection is inconsistent'; END IF;
         RETURN NEW;
       END $$`,
    );
    await queryRunner.query(
      `CREATE TRIGGER trg_catalog_course_publication_history_transition
       BEFORE INSERT ON ${schema}.catalog_course_publication_history
       FOR EACH ROW EXECUTE FUNCTION ${schema}.catalog_course_publication_history_transition_guard()`,
    );
    await queryRunner.query(
      `CREATE OR REPLACE FUNCTION ${schema}.catalog_course_revision_immutable_guard()
       RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'catalog course revisions are immutable'; END IF;
         IF NEW.id IS DISTINCT FROM OLD.id
           OR NEW.course_id IS DISTINCT FROM OLD.course_id
           OR NEW.revision_number IS DISTINCT FROM OLD.revision_number
           OR NEW.initial_generation IS DISTINCT FROM OLD.initial_generation
           OR NEW.source_revision_id IS DISTINCT FROM OLD.source_revision_id
           OR NEW.base_course_version IS DISTINCT FROM OLD.base_course_version
           OR NEW.minor_lineage_root_revision_id IS DISTINCT FROM OLD.minor_lineage_root_revision_id
           OR NEW.title IS DISTINCT FROM OLD.title
           OR NEW.description IS DISTINCT FROM OLD.description
           OR NEW.price_amount IS DISTINCT FROM OLD.price_amount
           OR NEW.price_currency IS DISTINCT FROM OLD.price_currency
           OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
           RAISE EXCEPTION 'catalog course revision authored snapshot is immutable';
         END IF;
         IF NEW.kind IS DISTINCT FROM OLD.kind
           AND ((OLD.kind = 'PENDING_LATER' AND NEW.kind IN ('MINOR','ADDITIVE','SUBSTANTIAL')
                    AND OLD.lifecycle = 'SUBMITTED' AND NEW.lifecycle = 'ACCEPTED'
                    AND NEW.resolved_classification = NEW.kind
                    AND NEW.reviewed_source_revision_id = NEW.source_revision_id
                    AND NEW.reviewed_course_version = NEW.base_course_version
                    AND EXISTS (
                      SELECT 1 FROM ${schema}.catalog_courses course
                      WHERE course.id = NEW.course_id
                        AND course.current_published_revision_id = NEW.source_revision_id
                        AND course.course_version = NEW.base_course_version
                    )) IS NOT TRUE) THEN
           RAISE EXCEPTION 'catalog course revision kind transition is immutable';
         END IF;
         RETURN NEW;
       END $$`,
    );
    await queryRunner.query(
      `CREATE OR REPLACE FUNCTION ${schema}.catalog_course_revision_membership_seal()
       RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF NEW.current_initial_candidate_id IS NOT NULL THEN
           INSERT INTO ${schema}.catalog_course_revision_membership_seals (course_revision_id)
           VALUES (NEW.current_initial_candidate_id) ON CONFLICT DO NOTHING;
         END IF;
         IF NEW.current_published_revision_id IS NOT NULL THEN
           INSERT INTO ${schema}.catalog_course_revision_membership_seals (course_revision_id)
           VALUES (NEW.current_published_revision_id) ON CONFLICT DO NOTHING;
         END IF;
         RETURN NEW;
       END $$`,
    );
  }

  public async down(): Promise<void> {
    throw new Error('Catalog migrations are forward-only.');
  }
}
