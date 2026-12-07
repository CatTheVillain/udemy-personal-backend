import type { MigrationInterface, QueryRunner } from 'typeorm';

import { identityMigrationSchema, qualifiedIdentityTable } from './identity-migration-schema';

/** Adds actor-scoped Commerce receipts that must reach a final state before commit. */
export class AddCommerceReceipts1761350400000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    const table = qualifiedIdentityTable(schema, 'commerce_receipts');
    const enforceFinalState = qualifiedIdentityTable(schema, 'commerce_receipts_require_completed');

    await queryRunner.query(
      `CREATE TABLE ${table} (
        id uuid CONSTRAINT pk_commerce_receipts PRIMARY KEY,
        actor_id uuid NOT NULL,
        idempotency_key varchar(128) NOT NULL CHECK (idempotency_key ~ '^[ -~]+$'),
        operation text NOT NULL CHECK (operation IN ('PROVISION', 'RESERVE', 'CAPTURE', 'RELEASE')),
        request_fingerprint text NOT NULL CHECK (btrim(request_fingerprint) <> ''),
        state text NOT NULL,
        frozen_payload_json text,
        created_at timestamptz NOT NULL,
        completed_at timestamptz,
        version integer NOT NULL CHECK (version >= 0),
        CONSTRAINT uq_commerce_receipts_actor_key UNIQUE (actor_id, idempotency_key),
        CONSTRAINT chk_commerce_receipts_state_shape CHECK (
          (state = 'PENDING' AND frozen_payload_json IS NULL AND completed_at IS NULL)
          OR (state = 'COMPLETED' AND frozen_payload_json IS NOT NULL AND completed_at IS NOT NULL)
        )
      )`,
    );
    // Deferred events also run for earlier PENDING row versions. Read the final row by ID.
    await queryRunner.query(
      `CREATE FUNCTION ${enforceFinalState}()
       RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF EXISTS (
           SELECT 1 FROM ${table} receipt
           WHERE receipt.id = NEW.id
             AND (receipt.state <> 'COMPLETED' OR receipt.frozen_payload_json IS NULL OR receipt.completed_at IS NULL)
         ) THEN
           RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Commerce receipt must be completed before commit.';
         END IF;
         RETURN NULL;
       END;
       $$`,
    );
    await queryRunner.query(
      `CREATE CONSTRAINT TRIGGER trg_commerce_receipts_require_completed
       AFTER INSERT OR UPDATE ON ${table}
       DEFERRABLE INITIALLY DEFERRED
       FOR EACH ROW EXECUTE FUNCTION ${enforceFinalState}()`,
    );
  }

  public async down(): Promise<void> {
    throw new Error('Commerce migrations are forward-only.');
  }
}
