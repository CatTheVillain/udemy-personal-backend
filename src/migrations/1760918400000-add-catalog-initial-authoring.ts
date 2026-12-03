import { MigrationInterface, QueryRunner } from 'typeorm';

import { identityMigrationSchema } from './identity-migration-schema';

export class AddCatalogInitialAuthoring1760918400000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    await queryRunner.query(
      `CREATE TABLE ${schema}.catalog_courses (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        owner_id uuid NOT NULL REFERENCES ${schema}.identity_users(id),
        current_initial_candidate_id uuid,
        current_published_revision_id uuid,
        course_version integer NOT NULL DEFAULT 0 CHECK (course_version >= 0),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )`,
    );
    await queryRunner.query(
      `CREATE TABLE ${schema}.catalog_course_revisions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        course_id uuid NOT NULL REFERENCES ${schema}.catalog_courses(id),
        revision_number integer NOT NULL CHECK (revision_number > 0),
        initial_generation integer NOT NULL CHECK (initial_generation > 0),
        kind varchar(16) NOT NULL CHECK (kind = 'INITIAL'),
        lifecycle varchar(16) NOT NULL CHECK (lifecycle IN ('DRAFT','SUBMITTED','ACCEPTED','RETURNED','SUPERSEDED')),
        title varchar(200) NOT NULL CHECK (char_length(title) > 0),
        description varchar(5000),
        price_amount bigint NOT NULL CHECK (price_amount >= 0 AND price_amount <= 9007199254740991),
        price_currency char(3) NOT NULL CHECK (price_currency ~ '^[A-Z]{3}$'),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_catalog_course_revision_number UNIQUE (course_id, revision_number),
        CONSTRAINT uq_catalog_course_initial_generation UNIQUE (course_id, initial_generation),
        CONSTRAINT uq_catalog_course_revision_course_id UNIQUE (course_id, id)
      )`,
    );
    await queryRunner.query(
      `ALTER TABLE ${schema}.catalog_courses
       ADD CONSTRAINT fk_catalog_courses_current_initial_candidate_same_course
       FOREIGN KEY (id, current_initial_candidate_id)
       REFERENCES ${schema}.catalog_course_revisions(course_id, id)`,
    );
    await queryRunner.query(
      `ALTER TABLE ${schema}.catalog_courses
       ADD CONSTRAINT fk_catalog_courses_current_published_revision_same_course
       FOREIGN KEY (id, current_published_revision_id)
       REFERENCES ${schema}.catalog_course_revisions(course_id, id)`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_catalog_current_unpublished_initial_candidate
       ON ${schema}.catalog_course_revisions (course_id)
       WHERE kind = 'INITIAL' AND lifecycle <> 'SUPERSEDED'`,
    );
    await queryRunner.query(
      `CREATE OR REPLACE FUNCTION ${schema}.catalog_course_revision_immutable_guard()
       RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF TG_OP = 'DELETE' THEN
           RAISE EXCEPTION 'catalog course revisions are immutable';
         END IF;
         IF NEW.id IS DISTINCT FROM OLD.id
           OR NEW.course_id IS DISTINCT FROM OLD.course_id
           OR NEW.revision_number IS DISTINCT FROM OLD.revision_number
           OR NEW.initial_generation IS DISTINCT FROM OLD.initial_generation
           OR NEW.kind IS DISTINCT FROM OLD.kind
           OR NEW.title IS DISTINCT FROM OLD.title
           OR NEW.description IS DISTINCT FROM OLD.description
           OR NEW.price_amount IS DISTINCT FROM OLD.price_amount
           OR NEW.price_currency IS DISTINCT FROM OLD.price_currency
           OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
           RAISE EXCEPTION 'catalog course revision authored snapshot is immutable';
         END IF;
         RETURN NEW;
       END $$`,
    );
    await queryRunner.query(
      `CREATE TRIGGER trg_catalog_course_revision_immutable
       BEFORE UPDATE OR DELETE ON ${schema}.catalog_course_revisions
       FOR EACH ROW EXECUTE FUNCTION ${schema}.catalog_course_revision_immutable_guard()`,
    );
    await queryRunner.query(
      `CREATE OR REPLACE FUNCTION ${schema}.catalog_current_initial_candidate_guard()
       RETURNS trigger LANGUAGE plpgsql AS $$
       DECLARE
         candidate_id uuid;
         candidate_course_id uuid;
       BEGIN
         IF TG_TABLE_NAME = 'catalog_courses' THEN
           candidate_id := NEW.current_initial_candidate_id;
           candidate_course_id := NEW.id;
         ELSE
           candidate_course_id := NEW.course_id;
           SELECT current_initial_candidate_id
             INTO candidate_id
             FROM ${schema}.catalog_courses
            WHERE id = candidate_course_id;
         END IF;

         IF candidate_id IS NULL THEN
           RETURN NULL;
         END IF;

         IF NOT EXISTS (
           SELECT 1
             FROM ${schema}.catalog_course_revisions
            WHERE id = candidate_id
              AND course_id = candidate_course_id
              AND kind = 'INITIAL'
              AND lifecycle <> 'SUPERSEDED'
         ) THEN
           RAISE EXCEPTION 'current initial candidate must reference a non-superseded initial revision of the same course';
         END IF;
         RETURN NULL;
       END $$`,
    );
    await queryRunner.query(
      `CREATE CONSTRAINT TRIGGER trg_catalog_current_initial_candidate_from_course
       AFTER INSERT OR UPDATE ON ${schema}.catalog_courses
       DEFERRABLE INITIALLY DEFERRED
       FOR EACH ROW EXECUTE FUNCTION ${schema}.catalog_current_initial_candidate_guard()`,
    );
    await queryRunner.query(
      `CREATE CONSTRAINT TRIGGER trg_catalog_current_initial_candidate_from_revision
       AFTER UPDATE ON ${schema}.catalog_course_revisions
       DEFERRABLE INITIALLY DEFERRED
       FOR EACH ROW EXECUTE FUNCTION ${schema}.catalog_current_initial_candidate_guard()`,
    );
    await queryRunner.query(
      `CREATE TABLE ${schema}.catalog_course_revision_membership_seals (
        course_revision_id uuid PRIMARY KEY REFERENCES ${schema}.catalog_course_revisions(id),
        sealed_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )`,
    );
    await queryRunner.query(
      `CREATE OR REPLACE FUNCTION ${schema}.catalog_course_revision_membership_seal_immutable_guard()
       RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         RAISE EXCEPTION 'catalog course revision lesson membership seal is immutable';
       END $$`,
    );
    await queryRunner.query(
      `CREATE TRIGGER trg_catalog_course_revision_membership_seal_immutable
       BEFORE UPDATE OR DELETE ON ${schema}.catalog_course_revision_membership_seals
       FOR EACH ROW EXECUTE FUNCTION ${schema}.catalog_course_revision_membership_seal_immutable_guard()`,
    );
    await queryRunner.query(
      `CREATE OR REPLACE FUNCTION ${schema}.catalog_course_revision_membership_seal()
       RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF NEW.current_initial_candidate_id IS NOT NULL THEN
           INSERT INTO ${schema}.catalog_course_revision_membership_seals (course_revision_id)
           VALUES (NEW.current_initial_candidate_id)
           ON CONFLICT (course_revision_id) DO NOTHING;
         END IF;
         IF NEW.current_published_revision_id IS NOT NULL THEN
           INSERT INTO ${schema}.catalog_course_revision_membership_seals (course_revision_id)
           VALUES (NEW.current_published_revision_id)
           ON CONFLICT (course_revision_id) DO NOTHING;
         END IF;
         RETURN NEW;
       END $$`,
    );
    await queryRunner.query(
      `CREATE TRIGGER trg_catalog_course_revision_membership_seal
       AFTER INSERT OR UPDATE OF current_initial_candidate_id, current_published_revision_id
       ON ${schema}.catalog_courses
       FOR EACH ROW EXECUTE FUNCTION ${schema}.catalog_course_revision_membership_seal()`,
    );
    await queryRunner.query(
      `CREATE TABLE ${schema}.catalog_course_revision_lessons (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        course_revision_id uuid NOT NULL REFERENCES ${schema}.catalog_course_revisions(id),
        stable_lesson_id uuid NOT NULL,
        title varchar(200) NOT NULL CHECK (char_length(title) > 0),
        lesson_order integer NOT NULL CHECK (lesson_order >= 0),
        content_provenance_id varchar(512),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_catalog_revision_lesson_order UNIQUE (course_revision_id, lesson_order),
        CONSTRAINT uq_catalog_revision_stable_lesson UNIQUE (course_revision_id, stable_lesson_id)
      )`,
    );
    await queryRunner.query(
      `CREATE OR REPLACE FUNCTION ${schema}.catalog_course_revision_lesson_immutable_guard()
       RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF TG_OP <> 'INSERT' THEN
           RAISE EXCEPTION 'catalog course revision lesson membership is immutable';
         END IF;

         PERFORM 1
           FROM ${schema}.catalog_course_revisions revision
          WHERE revision.id = NEW.course_revision_id
            AND revision.lifecycle = 'DRAFT'
          FOR UPDATE;

         IF NOT FOUND THEN
           RAISE EXCEPTION 'catalog course revision lesson membership is immutable';
         END IF;

         -- Keep this read separate: under READ COMMITTED it observes a seal committed while FOR UPDATE waited.
         IF EXISTS (
           SELECT 1
             FROM ${schema}.catalog_course_revision_membership_seals seal
            WHERE seal.course_revision_id = NEW.course_revision_id
         ) THEN
           RAISE EXCEPTION 'catalog course revision lesson membership is immutable';
         END IF;

         RETURN NEW;
       END $$`,
    );
    await queryRunner.query(
      `CREATE TRIGGER trg_catalog_course_revision_lesson_immutable
       BEFORE INSERT OR UPDATE OR DELETE ON ${schema}.catalog_course_revision_lessons
       FOR EACH ROW EXECUTE FUNCTION ${schema}.catalog_course_revision_lesson_immutable_guard()`,
    );
  }

  public async down(): Promise<void> {
    throw new Error('Catalog migrations are forward-only.');
  }
}
