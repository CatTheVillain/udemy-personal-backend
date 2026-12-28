import type { MigrationInterface, QueryRunner } from 'typeorm';

import { identityMigrationSchema } from './identity-migration-schema';

/** Durable private MDI-003 effect graph. No public provider or serving capability is selected here. */
export class AddMediaFileEffects1762560000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    await queryRunner.query(`
      CREATE TABLE ${schema}.media_file_effect_operations (
        id uuid PRIMARY KEY,
        generation_id uuid NOT NULL REFERENCES ${schema}.media_immutable_content(id),
        session_id uuid NOT NULL REFERENCES ${schema}.media_upload_sessions(id),
        intent_id uuid NOT NULL REFERENCES ${schema}.media_effect_intents(id),
        stage varchar(8) NOT NULL CHECK (stage IN ('ALLOCATE','WRITE','FINALIZE')),
        operation_key varchar(64) COLLATE "C" NOT NULL CHECK (operation_key ~ '^[0-9a-f]{64}$'),
        source_identity varchar(512) COLLATE "C" NOT NULL CHECK (char_length(source_identity) > 0),
        adapter_identity varchar(128) COLLATE "C" NOT NULL CHECK (char_length(adapter_identity) > 0),
        expected_sha256 varchar(64) NOT NULL CHECK (expected_sha256 ~ '^[0-9a-f]{64}$'),
        expected_byte_length integer NOT NULL CHECK (expected_byte_length > 0),
        predecessor_receipt_id uuid,
        predecessor_operation_key varchar(64) COLLATE "C",
        state varchar(10) NOT NULL CHECK (state IN ('PENDING','COMPLETED','TERMINAL')),
        CONSTRAINT uq_media_file_effect_operation_stage UNIQUE (generation_id, stage),
        CONSTRAINT uq_media_file_effect_operation_key UNIQUE (generation_id, stage, operation_key),
        CONSTRAINT fk_media_file_effect_operation_session FOREIGN KEY (generation_id, session_id)
          REFERENCES ${schema}.media_upload_sessions (generation_id, id),
        CONSTRAINT chk_media_file_effect_predecessor CHECK (
          (stage = 'ALLOCATE' AND predecessor_receipt_id IS NULL AND predecessor_operation_key IS NULL) OR
          (stage <> 'ALLOCATE' AND predecessor_receipt_id IS NOT NULL AND predecessor_operation_key IS NOT NULL)
        )
      );
      CREATE TABLE ${schema}.media_file_effect_outbox (
        id uuid PRIMARY KEY,
        operation_id uuid NOT NULL UNIQUE REFERENCES ${schema}.media_file_effect_operations(id),
        generation_id uuid NOT NULL,
        session_id uuid NOT NULL,
        stage varchar(8) NOT NULL CHECK (stage IN ('ALLOCATE','WRITE','FINALIZE')),
        operation_key varchar(64) COLLATE "C" NOT NULL,
        status varchar(10) NOT NULL CHECK (status IN ('PENDING','LEASED','COMPLETED','TERMINAL')),
        terminal_reason varchar(32),
        attempt integer NOT NULL CHECK (attempt BETWEEN 1 AND 3),
        fence_token bigint NOT NULL CHECK (fence_token > 0),
        leased_until timestamptz,
        retry_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        completed_at timestamptz,
        CONSTRAINT uq_media_file_effect_outbox_target UNIQUE (generation_id, stage, operation_key),
        CONSTRAINT uq_media_file_effect_outbox_receipt_target UNIQUE (id, generation_id, stage, operation_key),
        CONSTRAINT fk_media_file_effect_outbox_operation FOREIGN KEY (generation_id, stage, operation_key)
          REFERENCES ${schema}.media_file_effect_operations (generation_id, stage, operation_key),
        CONSTRAINT chk_media_file_effect_outbox_terminal_reason CHECK (
          (status = 'TERMINAL' AND terminal_reason IS NOT NULL AND terminal_reason IN
            ('CAPABILITY_UNAVAILABLE','SOURCE_UNAVAILABLE','MISMATCH','UNCERTAINTY','RETRY_EXHAUSTED'))
          OR (status <> 'TERMINAL' AND terminal_reason IS NULL)
        )
      );
      CREATE TABLE ${schema}.media_file_effect_work_receipts (
        id uuid PRIMARY KEY,
        outbox_id uuid NOT NULL REFERENCES ${schema}.media_file_effect_outbox(id),
        generation_id uuid NOT NULL,
        session_id uuid NOT NULL,
        stage varchar(8) NOT NULL CHECK (stage IN ('ALLOCATE','WRITE','FINALIZE')),
        operation_key varchar(64) COLLATE "C" NOT NULL,
        fence_token bigint NOT NULL CHECK (fence_token > 0),
        attempt integer NOT NULL CHECK (attempt BETWEEN 1 AND 3),
        status varchar(11) NOT NULL CHECK (status IN ('PENDING','LEASED','PROOF_READY','COMPLETED','RETRY','TERMINAL')),
        terminal_reason varchar(32),
        finalize_receipt_id uuid UNIQUE REFERENCES ${schema}.media_finalize_receipts(id),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        completed_at timestamptz,
        CONSTRAINT uq_media_file_effect_receipt_exact UNIQUE (outbox_id, fence_token, attempt),
        CONSTRAINT fk_media_file_effect_receipt_outbox FOREIGN KEY (outbox_id, generation_id, stage, operation_key)
          REFERENCES ${schema}.media_file_effect_outbox (id, generation_id, stage, operation_key),
        CONSTRAINT chk_media_file_effect_receipt_terminal_reason CHECK (
          (status = 'TERMINAL' AND terminal_reason IS NOT NULL AND terminal_reason IN
            ('CAPABILITY_UNAVAILABLE','SOURCE_UNAVAILABLE','MISMATCH','UNCERTAINTY','RETRY_EXHAUSTED'))
          OR (status <> 'TERMINAL' AND terminal_reason IS NULL)
        )
      );
      CREATE TABLE ${schema}.media_file_effect_sources (
        generation_id uuid PRIMARY KEY REFERENCES ${schema}.media_immutable_content(id),
        session_id uuid NOT NULL,
        source_identity varchar(512) COLLATE "C" NOT NULL UNIQUE,
        adapter_identity varchar(128) COLLATE "C" NOT NULL,
        sha256 varchar(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
        byte_length integer NOT NULL CHECK (byte_length > 0),
        bytes bytea NOT NULL,
        persisted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT fk_media_file_effect_source_session FOREIGN KEY (generation_id, session_id)
          REFERENCES ${schema}.media_upload_sessions (generation_id, id),
        CONSTRAINT chk_media_file_effect_source_length CHECK (octet_length(bytes) = byte_length)
      );
      CREATE TABLE ${schema}.media_file_effect_bytes (
        generation_id uuid PRIMARY KEY REFERENCES ${schema}.media_immutable_content(id),
        operation_key varchar(64) COLLATE "C" NOT NULL,
        fence_token bigint NOT NULL CHECK (fence_token > 0),
        sha256 varchar(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
        byte_length integer NOT NULL CHECK (byte_length > 0),
        bytes bytea NOT NULL,
        written_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT chk_media_file_effect_bytes_length CHECK (octet_length(bytes) = byte_length)
      );
      CREATE TABLE ${schema}.media_file_effect_recovery_probes (
        id uuid PRIMARY KEY,
        outbox_id uuid NOT NULL REFERENCES ${schema}.media_file_effect_outbox(id),
        receipt_id uuid NOT NULL REFERENCES ${schema}.media_file_effect_work_receipts(id),
        generation_id uuid NOT NULL REFERENCES ${schema}.media_immutable_content(id),
        stage varchar(8) NOT NULL CHECK (stage IN ('ALLOCATE','WRITE','FINALIZE')),
        operation_key varchar(64) COLLATE "C" NOT NULL CHECK (operation_key ~ '^[0-9a-f]{64}$'),
        fence_token bigint NOT NULL CHECK (fence_token > 0),
        attempt integer NOT NULL CHECK (attempt BETWEEN 1 AND 3),
        outcome varchar(18) NOT NULL CHECK (outcome IN
          ('PENDING','EXACT','TARGET_ABSENT','SOURCE_UNAVAILABLE','MISMATCH','UNCERTAINTY')),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        observed_at timestamptz,
        CONSTRAINT uq_media_file_effect_recovery_probe_authority UNIQUE (id, outbox_id, receipt_id, fence_token, attempt)
      );
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    void queryRunner;
    // MDI-003 facts are recovery evidence. Rollback is forward-only and never destroys them.
    throw new Error('MDI-003 media file effects migration is forward-only.');
  }
}
