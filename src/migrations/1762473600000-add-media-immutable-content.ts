import type { MigrationInterface, QueryRunner } from 'typeorm';

import { identityMigrationSchema } from './identity-migration-schema';

/** C3 storage is additive. Legacy associations and acquired bindings retain their existing tables. */
export class AddMediaImmutableContent1762473600000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    await queryRunner.query(`
      CREATE TABLE ${schema}.media_immutable_content (
        id uuid PRIMARY KEY,
        course_id uuid NOT NULL,
        course_revision_id uuid NOT NULL,
        stable_lesson_id uuid NOT NULL,
        content_provenance_id varchar(512) COLLATE "C" NOT NULL,
        content_kind varchar(5) NOT NULL,
        owner_id uuid NOT NULL REFERENCES ${schema}.identity_users(id),
        content_ref uuid NOT NULL UNIQUE,
        binding_version bigint NOT NULL CHECK (binding_version BETWEEN 0 AND 9007199254740991),
        ordinal bigint NOT NULL CHECK (ordinal BETWEEN 0 AND 9007199254740991),
        idempotency_key varchar(128) COLLATE "C" NOT NULL UNIQUE
          CHECK (idempotency_key ~ '^[a-zA-Z0-9_-]{1,128}$'),
        request_digest varchar(64) NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
        expected_content_version bigint CHECK (expected_content_version BETWEEN 0 AND 9007199254740991),
        expected_sha256 varchar(64) CHECK (expected_sha256 ~ '^[0-9a-f]{64}$'),
        expected_byte_length integer,
        text_document jsonb,
        text_sha256 varchar(64) CHECK (text_sha256 ~ '^[0-9a-f]{64}$'),
        state varchar(7) NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        ready_at timestamptz,
        ready_receipt_id uuid UNIQUE,
        CONSTRAINT fk_media_immutable_revision FOREIGN KEY (course_id, course_revision_id)
          REFERENCES ${schema}.catalog_course_revisions (course_id, id),
        CONSTRAINT fk_media_immutable_lesson FOREIGN KEY
          (course_revision_id, stable_lesson_id, content_provenance_id, content_kind)
          REFERENCES ${schema}.catalog_course_revision_lessons
            (course_revision_id, stable_lesson_id, content_provenance_id, media_source_kind),
        CONSTRAINT uq_media_immutable_binding UNIQUE (course_id, stable_lesson_id, binding_version),
        CONSTRAINT uq_media_immutable_ordinal UNIQUE (course_id, stable_lesson_id, ordinal),
        CONSTRAINT uq_media_immutable_pointer_target UNIQUE (course_id, stable_lesson_id, content_ref),
        CONSTRAINT uq_media_immutable_file_tuple UNIQUE
          (id, owner_id, expected_sha256, expected_byte_length),
        CONSTRAINT chk_media_immutable_shape CHECK (
          char_length(content_provenance_id) > 0 AND (
            (content_kind = 'TEXT' AND state = 'READY' AND ready_receipt_id IS NULL
              AND ready_at IS NOT NULL AND ready_at >= created_at AND text_sha256 IS NOT NULL
              AND num_nonnulls(expected_content_version, expected_sha256, expected_byte_length) = 0
              AND text_document IS NOT NULL AND jsonb_typeof(text_document) = 'object'
              AND jsonb_typeof(text_document->'blocks') = 'array'
              AND jsonb_path_exists(text_document, '$.blocks[0]')) OR
            (content_kind IN ('VIDEO', 'PDF') AND text_document IS NULL AND text_sha256 IS NULL
              AND num_nonnulls(expected_content_version, expected_sha256, expected_byte_length) = 3
              AND expected_byte_length > 0
              AND ((content_kind = 'VIDEO' AND expected_byte_length <= 268435456)
                OR (content_kind = 'PDF' AND expected_byte_length <= 26214400))
              AND ((state IN ('PENDING', 'FAILED') AND ready_at IS NULL AND ready_receipt_id IS NULL)
                OR (state = 'READY' AND ready_receipt_id IS NOT NULL
                  AND ready_at IS NOT NULL AND ready_at >= created_at)))
          )
        )
      );

      CREATE TABLE ${schema}.media_presentation_pointers (
        course_id uuid NOT NULL REFERENCES ${schema}.catalog_courses(id),
        stable_lesson_id uuid NOT NULL,
        active_ref uuid,
        content_version bigint NOT NULL CHECK (content_version BETWEEN 0 AND 9007199254740991),
        PRIMARY KEY (course_id, stable_lesson_id),
        CONSTRAINT fk_media_pointer_ref FOREIGN KEY (course_id, stable_lesson_id, active_ref)
          REFERENCES ${schema}.media_immutable_content (course_id, stable_lesson_id, content_ref),
        CONSTRAINT chk_media_pointer_state CHECK ((active_ref IS NULL) = (content_version = 0))
      );

      CREATE TABLE ${schema}.media_upload_sessions (
        id uuid PRIMARY KEY,
        generation_id uuid NOT NULL UNIQUE,
        owner_id uuid NOT NULL,
        staging_identity uuid NOT NULL UNIQUE,
        final_object_identity uuid NOT NULL UNIQUE,
        expected_sha256 varchar(64) NOT NULL,
        expected_byte_length integer NOT NULL,
        expires_at timestamptz NOT NULL,
        state varchar(11) NOT NULL CHECK (state IN ('OPEN','VERIFIED','CONSUMED','EXPIRED','UNAVAILABLE')),
        verified_source_identity varchar(512) COLLATE "C",
        verified_adapter_version varchar(128) COLLATE "C",
        verified_sha256 varchar(64),
        verified_byte_length integer,
        CONSTRAINT uq_media_session_generation UNIQUE (generation_id, id),
        CONSTRAINT fk_media_upload_generation FOREIGN KEY
          (generation_id, owner_id, expected_sha256, expected_byte_length)
          REFERENCES ${schema}.media_immutable_content (id, owner_id, expected_sha256, expected_byte_length),
        CONSTRAINT chk_media_session_verification CHECK (
          (state IN ('OPEN','EXPIRED','UNAVAILABLE') AND
            num_nonnulls(verified_source_identity, verified_adapter_version,
              verified_sha256, verified_byte_length) = 0)
          OR (state IN ('VERIFIED','CONSUMED','EXPIRED','UNAVAILABLE') AND
            num_nonnulls(verified_source_identity, verified_adapter_version,
              verified_sha256, verified_byte_length) = 4
            AND char_length(verified_source_identity) > 0 AND char_length(verified_adapter_version) > 0
            AND verified_sha256 = expected_sha256 AND verified_byte_length = expected_byte_length)
        )
      );

      CREATE TABLE ${schema}.media_effect_intents (
        id uuid PRIMARY KEY,
        generation_id uuid NOT NULL,
        session_id uuid NOT NULL,
        stage varchar(8) NOT NULL CHECK (stage IN ('ALLOCATE','WRITE','FINALIZE')),
        staging_identity uuid NOT NULL,
        final_object_identity uuid NOT NULL,
        expected_sha256 varchar(64) NOT NULL CHECK (expected_sha256 ~ '^[0-9a-f]{64}$'),
        expected_byte_length integer NOT NULL CHECK (expected_byte_length > 0),
        expected_content_version bigint NOT NULL CHECK (expected_content_version BETWEEN 0 AND 9007199254740991),
        correlation_id uuid NOT NULL UNIQUE,
        payload_version integer NOT NULL CHECK (payload_version > 0),
        state varchar(9) NOT NULL CHECK (state IN ('PENDING','COMPLETED','FAILED')),
        CONSTRAINT fk_media_intent_session FOREIGN KEY (generation_id, session_id)
          REFERENCES ${schema}.media_upload_sessions (generation_id, id),
        CONSTRAINT uq_media_intent_stage UNIQUE (generation_id, stage),
        CONSTRAINT uq_media_fenced_intent UNIQUE (generation_id, stage, id)
      );

      CREATE TABLE ${schema}.media_stage_fences (
        generation_id uuid NOT NULL,
        stage varchar(8) NOT NULL,
        intent_id uuid NOT NULL,
        token bigint NOT NULL CHECK (token > 0),
        attempt integer NOT NULL CHECK (attempt > 0),
        expires_at timestamptz NOT NULL,
        state varchar(9) NOT NULL CHECK (state IN ('ACTIVE','COMPLETED','FAILED')),
        PRIMARY KEY (generation_id, stage),
        CONSTRAINT fk_media_fence_intent FOREIGN KEY (generation_id, stage, intent_id)
          REFERENCES ${schema}.media_effect_intents (generation_id, stage, id)
      );

      CREATE TABLE ${schema}.media_finalize_receipts (
        id uuid PRIMARY KEY,
        generation_id uuid NOT NULL REFERENCES ${schema}.media_immutable_content(id),
        session_id uuid NOT NULL REFERENCES ${schema}.media_upload_sessions(id),
        intent_id uuid NOT NULL REFERENCES ${schema}.media_effect_intents(id),
        stage varchar(8) NOT NULL CHECK (stage IN ('ALLOCATE','WRITE','FINALIZE')),
        fence_token bigint NOT NULL CHECK (fence_token > 0),
        source_identity varchar(512) COLLATE "C" NOT NULL CHECK (char_length(source_identity) > 0),
        object_identity uuid NOT NULL,
        sha256 varchar(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
        byte_length integer NOT NULL CHECK (byte_length > 0),
        expected_content_version bigint NOT NULL CHECK (expected_content_version BETWEEN 0 AND 9007199254740991),
        verifier varchar(32) COLLATE "C" NOT NULL,
        status varchar(8) NOT NULL CHECK (status IN ('PENDING','VERIFIED','REJECTED')),
        consumed_at timestamptz,
        CONSTRAINT uq_media_receipt_generation UNIQUE (id, generation_id),
        CONSTRAINT chk_media_receipt_consumed CHECK (
          consumed_at IS NULL OR (status = 'VERIFIED' AND verifier = 'MEDIA_FINALIZER')
        )
      );
      ALTER TABLE ${schema}.media_immutable_content
        ADD CONSTRAINT fk_media_ready_receipt FOREIGN KEY (ready_receipt_id, id)
          REFERENCES ${schema}.media_finalize_receipts (id, generation_id);
      CREATE UNIQUE INDEX uq_media_consumed_finalize
        ON ${schema}.media_finalize_receipts (generation_id) WHERE consumed_at IS NOT NULL;
    `);
    await queryRunner.query(`
      CREATE VIEW ${schema}.media_file_finalize_facts AS
      SELECT r.id AS receipt_id, g.id AS generation_id, s.id AS session_id, i.id AS intent_id,
        (r.status = 'VERIFIED' AND r.verifier = 'MEDIA_FINALIZER') AS verified,
        (r.stage = 'FINALIZE' AND i.stage = 'FINALIZE' AND i.payload_version = 1
          AND g.content_kind IN ('VIDEO','PDF') AND s.generation_id = g.id
          AND i.generation_id = g.id AND i.session_id = s.id
          AND s.owner_id = g.owner_id AND i.staging_identity = s.staging_identity
          AND r.source_identity = s.verified_source_identity
          AND length(s.verified_adapter_version) > 0
          AND r.object_identity = s.final_object_identity AND r.object_identity = i.final_object_identity
          AND r.sha256 = g.expected_sha256 AND r.sha256 = s.expected_sha256
          AND r.sha256 = s.verified_sha256 AND r.sha256 = i.expected_sha256
          AND r.byte_length = g.expected_byte_length AND r.byte_length = s.expected_byte_length
          AND r.byte_length = s.verified_byte_length AND r.byte_length = i.expected_byte_length
          AND r.expected_content_version = g.expected_content_version
          AND r.expected_content_version = i.expected_content_version) IS TRUE AS exact,
        f.intent_id = i.id AND f.token = r.fence_token AS current_fence,
        (s.state = 'VERIFIED' AND i.state = 'PENDING' AND f.state = 'ACTIVE'
          AND s.expires_at > clock_timestamp() AND f.expires_at > clock_timestamp()
          AND r.consumed_at IS NULL) AS eligible,
        (s.state = 'CONSUMED' AND i.state = 'COMPLETED' AND f.state = 'COMPLETED'
          AND r.consumed_at IS NOT NULL) AS committed
      FROM ${schema}.media_finalize_receipts r
      JOIN ${schema}.media_immutable_content g ON g.id = r.generation_id
      JOIN ${schema}.media_upload_sessions s ON s.id = r.session_id
      JOIN ${schema}.media_effect_intents i ON i.id = r.intent_id
      LEFT JOIN ${schema}.media_stage_fences f ON f.generation_id = g.id AND f.stage = 'FINALIZE';

      CREATE FUNCTION ${schema}.media_c3_retain_identity() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          RAISE EXCEPTION 'Immutable Media history' USING ERRCODE = '23514';
        END IF;
        IF (to_jsonb(NEW) - TG_ARGV[0]::text[]) IS DISTINCT FROM
           (to_jsonb(OLD) - TG_ARGV[0]::text[]) THEN
          RAISE EXCEPTION 'Immutable Media identity' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER trg_media_content_identity BEFORE UPDATE OR DELETE ON ${schema}.media_immutable_content
        FOR EACH ROW EXECUTE FUNCTION ${schema}.media_c3_retain_identity('{state,ready_at,ready_receipt_id}');
      CREATE TRIGGER trg_media_session_identity BEFORE UPDATE OR DELETE ON ${schema}.media_upload_sessions
        FOR EACH ROW EXECUTE FUNCTION ${schema}.media_c3_retain_identity(
          '{state,verified_source_identity,verified_adapter_version,verified_sha256,verified_byte_length}');
      CREATE TRIGGER trg_media_intent_identity BEFORE UPDATE OR DELETE ON ${schema}.media_effect_intents
        FOR EACH ROW EXECUTE FUNCTION ${schema}.media_c3_retain_identity('{state}');
      CREATE TRIGGER trg_media_fence_identity BEFORE UPDATE OR DELETE ON ${schema}.media_stage_fences
        FOR EACH ROW EXECUTE FUNCTION ${schema}.media_c3_retain_identity('{token,attempt,expires_at,state}');
      CREATE TRIGGER trg_media_receipt_identity BEFORE UPDATE OR DELETE ON ${schema}.media_finalize_receipts
        FOR EACH ROW EXECUTE FUNCTION ${schema}.media_c3_retain_identity('{consumed_at}');

      CREATE FUNCTION ${schema}.media_c3_check_terminal() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_TABLE_NAME = 'media_stage_fences' AND TG_OP = 'UPDATE' THEN
          IF OLD.state <> 'ACTIVE' OR NEW.token < OLD.token OR NEW.attempt < OLD.attempt
            OR (NEW.attempt > OLD.attempt AND NEW.token = OLD.token)
            OR (NEW.expires_at IS DISTINCT FROM OLD.expires_at AND NEW.token = OLD.token) THEN
            RAISE EXCEPTION 'Invalid Media stage fence transition' USING ERRCODE = '23514';
          END IF;
        ELSIF TG_TABLE_NAME = 'media_effect_intents' AND TG_OP = 'UPDATE' THEN
          IF OLD.state <> 'PENDING' THEN
            RAISE EXCEPTION 'Terminal Media effect intent' USING ERRCODE = '23514';
          END IF;
        ELSIF TG_TABLE_NAME = 'media_upload_sessions' AND TG_OP = 'UPDATE' THEN
          IF OLD.state NOT IN ('OPEN','VERIFIED') OR
            (OLD.state = 'VERIFIED' AND (NEW.state = 'OPEN' OR
              ROW(NEW.verified_source_identity,NEW.verified_adapter_version,
                NEW.verified_sha256,NEW.verified_byte_length)
              IS DISTINCT FROM ROW(OLD.verified_source_identity,OLD.verified_adapter_version,
                OLD.verified_sha256,OLD.verified_byte_length))) OR
            (OLD.state = 'OPEN' AND NEW.state = 'CONSUMED') THEN
            RAISE EXCEPTION 'Invalid Media source transition' USING ERRCODE = '23514';
          END IF;
        ELSIF TG_TABLE_NAME = 'media_finalize_receipts' AND TG_OP = 'UPDATE' THEN
          IF OLD.consumed_at IS NOT NULL OR NEW.consumed_at IS NULL THEN
            RAISE EXCEPTION 'Immutable Media receipt consumption' USING ERRCODE = '23514';
          END IF;
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER trg_media_session_terminal BEFORE UPDATE ON ${schema}.media_upload_sessions
        FOR EACH ROW EXECUTE FUNCTION ${schema}.media_c3_check_terminal();
      CREATE TRIGGER trg_media_intent_terminal BEFORE UPDATE ON ${schema}.media_effect_intents
        FOR EACH ROW EXECUTE FUNCTION ${schema}.media_c3_check_terminal();
      CREATE TRIGGER trg_media_fence_terminal BEFORE UPDATE ON ${schema}.media_stage_fences
        FOR EACH ROW EXECUTE FUNCTION ${schema}.media_c3_check_terminal();
      CREATE TRIGGER trg_media_receipt_terminal BEFORE UPDATE ON ${schema}.media_finalize_receipts
        FOR EACH ROW EXECUTE FUNCTION ${schema}.media_c3_check_terminal();

      CREATE FUNCTION ${schema}.media_c3_check_content() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'INSERT' THEN
          IF NOT EXISTS (SELECT 1 FROM ${schema}.catalog_courses
                         WHERE id = NEW.course_id AND owner_id = NEW.owner_id)
             OR (NEW.content_kind <> 'TEXT' AND NEW.state <> 'PENDING') THEN
            RAISE EXCEPTION 'Invalid initial Media content' USING ERRCODE = '23514';
          END IF;
        ELSIF OLD.state <> 'PENDING' OR (NEW.state = 'READY' AND NOT EXISTS (
          SELECT 1 FROM ${schema}.media_file_finalize_facts
          WHERE receipt_id = NEW.ready_receipt_id AND generation_id = NEW.id
            AND verified AND exact AND current_fence AND committed
        )) THEN
          RAISE EXCEPTION 'Invalid Media readiness transition' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER trg_media_content_state BEFORE INSERT OR UPDATE ON ${schema}.media_immutable_content
        FOR EACH ROW EXECUTE FUNCTION ${schema}.media_c3_check_content();

      CREATE FUNCTION ${schema}.media_c3_check_pointer() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          RAISE EXCEPTION 'Immutable Media presentation history' USING ERRCODE = '23514';
        END IF;
        IF (TG_OP = 'UPDATE' AND (
          ROW(NEW.course_id, NEW.stable_lesson_id) IS DISTINCT FROM ROW(OLD.course_id, OLD.stable_lesson_id)
          OR NEW.content_version <= OLD.content_version
        )) OR (NEW.active_ref IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM ${schema}.media_immutable_content content
          WHERE (content.course_id, content.stable_lesson_id, content.content_ref) =
                (NEW.course_id, NEW.stable_lesson_id, NEW.active_ref) AND content.state = 'READY'
        )) THEN
          RAISE EXCEPTION 'Invalid Media presentation pointer' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER trg_media_pointer_state BEFORE INSERT OR UPDATE OR DELETE
        ON ${schema}.media_presentation_pointers FOR EACH ROW EXECUTE FUNCTION ${schema}.media_c3_check_pointer()
    `);
  }

  public async down(): Promise<void> {
    throw new Error('Media immutable content migrations are forward-only.');
  }
}
