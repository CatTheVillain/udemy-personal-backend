import { MigrationInterface, QueryRunner } from 'typeorm';

import { identityMigrationSchema, qualifiedIdentityTable } from './identity-migration-schema';

export class AddIdentityPasswordRecovery1761696000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    const users = qualifiedIdentityTable(schema, 'identity_users');
    const sessions = qualifiedIdentityTable(schema, 'identity_sessions');
    const tokens = qualifiedIdentityTable(schema, 'identity_password_reset_tokens');
    const intents = qualifiedIdentityTable(schema, 'identity_password_reset_delivery_intents');
    const throttles = qualifiedIdentityTable(schema, 'identity_password_reset_throttles');

    await queryRunner.query(`
      CREATE TABLE ${tokens} (
        id uuid PRIMARY KEY,
        user_id uuid NOT NULL REFERENCES ${users}(id) ON DELETE CASCADE,
        token_hash char(64) NOT NULL,
        issued_at timestamptz NOT NULL,
        expires_at timestamptz NOT NULL,
        revoked_at timestamptz,
        consumed_at timestamptz,
        CONSTRAINT uq_identity_reset_token_hash UNIQUE (token_hash),
        CONSTRAINT chk_identity_reset_token_hash CHECK (token_hash ~ '^[0-9a-f]{64}$'),
        CONSTRAINT chk_identity_reset_token_expiry CHECK (expires_at > issued_at),
        CONSTRAINT chk_identity_reset_token_lifecycle CHECK (
          (revoked_at IS NULL OR (consumed_at IS NULL AND revoked_at >= issued_at))
          AND (consumed_at IS NULL OR (consumed_at >= issued_at AND consumed_at < expires_at))
        )
      )
    `);
    await queryRunner.query(`
      CREATE INDEX idx_identity_reset_active_user ON ${tokens} (user_id, issued_at DESC, id)
        WHERE revoked_at IS NULL AND consumed_at IS NULL
    `);
    await queryRunner.query(`
      CREATE INDEX idx_identity_reset_token_expiry ON ${tokens} (expires_at, id)
    `);
    await queryRunner.query(`
      CREATE TABLE ${intents} (
        id uuid PRIMARY KEY,
        reset_token_id uuid NOT NULL UNIQUE REFERENCES ${tokens}(id) ON DELETE CASCADE,
        state varchar(16) NOT NULL,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        CONSTRAINT chk_identity_reset_intent_state CHECK (
          state IN ('pending', 'delivered', 'unavailable', 'unknown', 'superseded')
        ),
        CONSTRAINT chk_identity_reset_intent_timestamps CHECK (updated_at >= created_at)
      )
    `);
    await queryRunner.query(`
      CREATE TABLE ${throttles} (
        id uuid PRIMARY KEY,
        key_hash char(64) NOT NULL UNIQUE,
        window_started_at timestamptz NOT NULL,
        expires_at timestamptz NOT NULL,
        attempt_count integer NOT NULL,
        CONSTRAINT chk_identity_reset_throttle_window CHECK (
          key_hash ~ '^[0-9a-f]{64}$' AND attempt_count > 0 AND expires_at > window_started_at
        )
      )
    `);
    await queryRunner.query(`
      CREATE INDEX idx_identity_reset_throttle_expiry ON ${throttles} (expires_at, id)
    `);
    await queryRunner.query(`
      CREATE INDEX idx_identity_sessions_active_user ON ${sessions} (user_id)
        WHERE state = 'authenticated' AND revoked_at IS NULL
    `);
  }

  public async down(): Promise<void> {
    throw new Error('Identity migrations are forward-only.');
  }
}
