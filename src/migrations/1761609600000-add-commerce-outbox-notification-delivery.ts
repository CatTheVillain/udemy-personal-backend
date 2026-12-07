import type { MigrationInterface, QueryRunner } from 'typeorm';

import { identityMigrationSchema, qualifiedIdentityTable } from './identity-migration-schema';

/** Adds durable Commerce notification events and synthetic sink delivery receipts. */
export class AddCommerceOutboxNotificationDelivery1761609600000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    const orders = qualifiedIdentityTable(schema, 'commerce_orders');
    const outbox = qualifiedIdentityTable(schema, 'commerce_outbox_events');
    const deliveries = qualifiedIdentityTable(schema, 'synthetic_notification_deliveries');
    await queryRunner.query(
      `CREATE TABLE ${outbox} (
        id uuid CONSTRAINT pk_commerce_outbox_events PRIMARY KEY,
        order_id uuid NOT NULL,
        dedupe_key text NOT NULL,
        payload_version integer NOT NULL CHECK (payload_version = 1),
        payload_json text NOT NULL,
        state text NOT NULL CHECK (state IN ('PENDING', 'LEASED', 'DELIVERED', 'TERMINAL_FAILED')),
        owner_token uuid NULL,
        lease_expires_at timestamptz NULL,
        attempt_count integer NOT NULL CHECK (attempt_count >= 0 AND attempt_count <= 3),
        next_attempt_at timestamptz NOT NULL,
        delivered_at timestamptz NULL,
        permanent_failure_code text NULL,
        last_failure_code text NULL,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        version integer NOT NULL CHECK (version >= 0),
        CONSTRAINT uq_commerce_outbox_events_dedupe_key UNIQUE (dedupe_key),
        CONSTRAINT fk_commerce_outbox_events_order FOREIGN KEY (order_id) REFERENCES ${orders} (id) ON DELETE RESTRICT,
        CONSTRAINT ck_commerce_outbox_events_lease CHECK (
          (state = 'LEASED' AND owner_token IS NOT NULL AND lease_expires_at IS NOT NULL)
          OR (state <> 'LEASED' AND owner_token IS NULL AND lease_expires_at IS NULL)
        ),
        CONSTRAINT ck_commerce_outbox_events_delivery CHECK ((state = 'DELIVERED') = (delivered_at IS NOT NULL)),
        CONSTRAINT ck_commerce_outbox_events_attempt_terminal CHECK (attempt_count <> 3 OR state = 'TERMINAL_FAILED'),
        CONSTRAINT ck_commerce_outbox_events_permanent CHECK (state = 'TERMINAL_FAILED' OR permanent_failure_code IS NULL)
      )`,
    );
    await queryRunner.query(
      `CREATE INDEX idx_commerce_outbox_events_due ON ${outbox} (next_attempt_at, id) WHERE state = 'PENDING'`,
    );
    await queryRunner.query(
      `CREATE INDEX idx_commerce_outbox_events_expired_lease ON ${outbox} (lease_expires_at, id) WHERE state = 'LEASED'`,
    );
    await queryRunner.query(
      `CREATE TABLE ${deliveries} (
        id uuid CONSTRAINT pk_synthetic_notification_deliveries PRIMARY KEY,
        outbox_event_id uuid NOT NULL,
        dedupe_key uuid NOT NULL,
        payload_digest text NOT NULL,
        delivered_at timestamptz NOT NULL,
        CONSTRAINT uq_synthetic_notification_deliveries_dedupe_key UNIQUE (dedupe_key),
        CONSTRAINT ck_synthetic_notification_deliveries_dedupe_key CHECK (dedupe_key = outbox_event_id),
        CONSTRAINT fk_synthetic_notification_deliveries_outbox FOREIGN KEY (outbox_event_id) REFERENCES ${outbox} (id) ON DELETE RESTRICT
      )`,
    );
  }
  public async down(): Promise<void> {
    throw new Error('Commerce migrations are forward-only.');
  }
}
