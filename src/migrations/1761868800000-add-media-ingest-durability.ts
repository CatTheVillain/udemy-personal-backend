import { MigrationInterface, QueryRunner } from 'typeorm';

import { identityMigrationSchema } from './identity-migration-schema';

export class AddMediaIngestDurability1761868800000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    await queryRunner.query(`
      CREATE TABLE ${schema}.media_owner_ingest_leases (
        owner_id uuid PRIMARY KEY REFERENCES ${schema}.identity_users (id),
        admission_token uuid NOT NULL,
        operation_id uuid NOT NULL REFERENCES ${schema}.media_file_operations (id),
        work_ends_at timestamptz NOT NULL,
        expires_at timestamptz NOT NULL,
        CONSTRAINT chk_media_ingest_lease_window CHECK (
          expires_at - work_ends_at = interval '30 seconds'
        )
      );

      ALTER TABLE ${schema}.media_file_operations
        ADD COLUMN admission_count integer NOT NULL DEFAULT 0,
        ADD COLUMN put_count integer NOT NULL DEFAULT 0,
        ADD COLUMN head_count integer NOT NULL DEFAULT 0,
        ADD COLUMN receipt_kind varchar(5),
        ADD COLUMN receipt_byte_length integer,
        ADD COLUMN receipt_sha256 varchar(64),
        ADD COLUMN receipt_marker varchar(64),
        ADD COLUMN receipt_accepted_at timestamptz,
        ADD COLUMN fence uuid,
        ADD COLUMN effect_admission_token uuid,
        ADD COLUMN effect_token uuid,
        ADD COLUMN effect_action varchar(4),
        ADD COLUMN get_authorized boolean NOT NULL DEFAULT false,
        ADD CONSTRAINT chk_media_ingest_budget CHECK (
          admission_count BETWEEN 0 AND 6 AND put_count BETWEEN 0 AND 3
          AND head_count BETWEEN 0 AND 6
        ),
        ADD CONSTRAINT chk_media_ingest_receipt CHECK (
          (put_count = 0 AND num_nonnulls(receipt_kind, receipt_byte_length, receipt_sha256,
            receipt_marker, receipt_accepted_at) = 0)
          OR
          (put_count > 0 AND num_nonnulls(receipt_kind, receipt_byte_length, receipt_sha256,
            receipt_marker, receipt_accepted_at) = 5 AND receipt_kind = content_kind
            AND receipt_byte_length = expected_byte_length AND receipt_sha256 = expected_sha256
            AND receipt_marker = storage_marker AND receipt_accepted_at >= created_at)
        ),
        ADD CONSTRAINT chk_media_ingest_effect CHECK (
          (put_count = 0 AND head_count = 0 AND
            num_nonnulls(fence, effect_admission_token, effect_token, effect_action) = 0)
          OR
          (put_count > 0 AND
            num_nonnulls(fence, effect_admission_token, effect_token, effect_action) = 4
            AND (effect_action = 'PUT' OR (effect_action = 'HEAD' AND head_count > 0)))
        ),
        ADD CONSTRAINT chk_media_ingest_get CHECK (
          NOT get_authorized OR (effect_action IS NOT NULL AND effect_action = 'HEAD')
        ),
        ADD CONSTRAINT chk_media_ingest_terminal CHECK (
          state = 'PENDING' OR (head_count > 0 AND effect_action = 'HEAD'
            AND (state = 'FAILED' OR get_authorized))
        )
    `);

    await queryRunner.query(`
      CREATE FUNCTION ${schema}.media_ingest_preserve_identity() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN
          RAISE EXCEPTION 'Immutable Media operation' USING ERRCODE = '23514';
        END IF;
        IF ROW(NEW.id, NEW.association_id, NEW.content_kind, NEW.locator, NEW.generation_id,
               NEW.object_key_suffix, NEW.storage_marker, NEW.expected_sha256,
               NEW.expected_byte_length, NEW.created_at)
            IS DISTINCT FROM
           ROW(OLD.id, OLD.association_id, OLD.content_kind, OLD.locator, OLD.generation_id,
               OLD.object_key_suffix, OLD.storage_marker, OLD.expected_sha256,
               OLD.expected_byte_length, OLD.created_at)
           OR (OLD.receipt_accepted_at IS NOT NULL AND
               NEW.receipt_accepted_at IS DISTINCT FROM OLD.receipt_accepted_at)
           OR NEW.admission_count < OLD.admission_count OR NEW.put_count < OLD.put_count
           OR NEW.head_count < OLD.head_count
           OR (OLD.state <> 'PENDING' AND
               ROW(NEW.state, NEW.verified_at, NEW.fence, NEW.effect_admission_token,
                   NEW.effect_token, NEW.effect_action, NEW.get_authorized, NEW.put_count,
                   NEW.head_count)
               IS DISTINCT FROM
               ROW(OLD.state, OLD.verified_at, OLD.fence, OLD.effect_admission_token,
                   OLD.effect_token, OLD.effect_action, OLD.get_authorized, OLD.put_count,
                   OLD.head_count)) THEN
          RAISE EXCEPTION 'Immutable Media operation facts' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER trg_media_ingest_preserve_identity
        BEFORE UPDATE OR DELETE ON ${schema}.media_file_operations
        FOR EACH ROW EXECUTE FUNCTION ${schema}.media_ingest_preserve_identity()
    `);
  }

  public async down(): Promise<void> {
    throw new Error('Media ingest migrations are forward-only.');
  }
}
