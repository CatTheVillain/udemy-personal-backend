import type { MigrationInterface, QueryRunner } from 'typeorm';

import { identityMigrationSchema, qualifiedIdentityTable } from './identity-migration-schema';

/** Persists conserved Commerce funding buckets and their reservation history. */
export class AddCommerceFundingLedger1761436800000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    const accounts = qualifiedIdentityTable(schema, 'commerce_funding_accounts');
    const carts = qualifiedIdentityTable(schema, 'commerce_carts');
    const orders = qualifiedIdentityTable(schema, 'commerce_orders');
    const attempts = qualifiedIdentityTable(schema, 'commerce_settlement_attempts');
    const reservations = qualifiedIdentityTable(schema, 'commerce_attempt_reservations');
    const receipts = qualifiedIdentityTable(schema, 'commerce_receipts');

    // Widen each operand before addition so even an invalid int32 tuple reaches the CHECK.
    await queryRunner.query(
      `CREATE TABLE ${accounts} (
        id uuid CONSTRAINT pk_commerce_funding_accounts PRIMARY KEY,
        actor_id uuid NOT NULL,
        currency_code text NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
        initial_minor_units integer NOT NULL CHECK (initial_minor_units >= 0),
        available_minor_units integer NOT NULL CHECK (available_minor_units >= 0),
        held_minor_units integer NOT NULL CHECK (held_minor_units >= 0),
        captured_minor_units integer NOT NULL CHECK (captured_minor_units >= 0),
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        version integer NOT NULL CHECK (version >= 0),
        CONSTRAINT uq_commerce_funding_accounts_actor_currency UNIQUE (actor_id, currency_code),
        CONSTRAINT chk_commerce_funding_accounts_conservation CHECK (
          initial_minor_units::bigint =
            available_minor_units::bigint + held_minor_units::bigint + captured_minor_units::bigint
        )
      )`,
    );
    await queryRunner.query(
      `CREATE TABLE ${carts} (
        id uuid CONSTRAINT pk_commerce_carts PRIMARY KEY,
        actor_id uuid NOT NULL,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        version integer NOT NULL CHECK (version >= 0),
        CONSTRAINT uq_commerce_carts_actor UNIQUE (actor_id)
      )`,
    );
    await queryRunner.query(
      `CREATE TABLE ${orders} (
        id uuid CONSTRAINT pk_commerce_orders PRIMARY KEY,
        actor_id uuid NOT NULL,
        cart_id uuid NOT NULL,
        currency_code text NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
        total_minor_units integer NOT NULL CHECK (total_minor_units >= 0),
        status text NOT NULL CHECK (status IN ('RESERVED', 'CAPTURED', 'RELEASED', 'EXPIRED')),
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        version integer NOT NULL CHECK (version >= 0),
        CONSTRAINT fk_commerce_orders_cart FOREIGN KEY (cart_id) REFERENCES ${carts} (id) ON DELETE RESTRICT
      )`,
    );
    await queryRunner.query(
      `CREATE TABLE ${attempts} (
        id uuid CONSTRAINT pk_commerce_settlement_attempts PRIMARY KEY,
        order_id uuid NOT NULL,
        state text NOT NULL CHECK (state IN ('RESERVED', 'CAPTURED', 'RELEASED', 'EXPIRED')),
        expires_at timestamptz NOT NULL,
        captured_at timestamptz,
        released_at timestamptz,
        expired_at timestamptz,
        version integer NOT NULL CHECK (version >= 0),
        CONSTRAINT uq_commerce_settlement_attempts_order UNIQUE (order_id),
        CONSTRAINT uq_commerce_settlement_attempts_identity UNIQUE (id, order_id),
        CONSTRAINT fk_commerce_settlement_attempts_order FOREIGN KEY (order_id)
          REFERENCES ${orders} (id) ON DELETE RESTRICT
      )`,
    );
    await queryRunner.query(
      `CREATE TABLE ${reservations} (
        id uuid CONSTRAINT pk_commerce_attempt_reservations PRIMARY KEY,
        attempt_id uuid NOT NULL,
        order_id uuid NOT NULL,
        account_id uuid NOT NULL,
        held_minor_units integer NOT NULL CHECK (held_minor_units >= 0),
        state text NOT NULL CHECK (state IN ('RESERVED', 'CAPTURED', 'RELEASED', 'EXPIRED')),
        reserved_at timestamptz NOT NULL,
        captured_at timestamptz,
        released_at timestamptz,
        expired_at timestamptz,
        origin_receipt_id uuid NOT NULL,
        version integer NOT NULL CHECK (version >= 0),
        CONSTRAINT uq_commerce_attempt_reservations_attempt UNIQUE (attempt_id),
        CONSTRAINT fk_commerce_attempt_reservations_attempt_order FOREIGN KEY (attempt_id, order_id)
          REFERENCES ${attempts} (id, order_id) ON DELETE RESTRICT,
        CONSTRAINT fk_commerce_attempt_reservations_order FOREIGN KEY (order_id)
          REFERENCES ${orders} (id) ON DELETE RESTRICT,
        CONSTRAINT fk_commerce_attempt_reservations_account FOREIGN KEY (account_id)
          REFERENCES ${accounts} (id) ON DELETE RESTRICT,
        CONSTRAINT fk_commerce_attempt_reservations_receipt FOREIGN KEY (origin_receipt_id)
          REFERENCES ${receipts} (id) ON DELETE RESTRICT
      )`,
    );
  }

  public async down(): Promise<void> {
    throw new Error('Commerce migrations are forward-only.');
  }
}
