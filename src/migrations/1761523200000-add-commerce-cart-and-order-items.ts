import type { MigrationInterface, QueryRunner } from 'typeorm';

import { identityMigrationSchema, qualifiedIdentityTable } from './identity-migration-schema';

/** Adds Commerce Cart membership and immutable purchase lines. */
export class AddCommerceCartAndOrderItems1761523200000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const schema = identityMigrationSchema(queryRunner);
    const carts = qualifiedIdentityTable(schema, 'commerce_carts');
    const cartItems = qualifiedIdentityTable(schema, 'commerce_cart_items');
    const orders = qualifiedIdentityTable(schema, 'commerce_orders');
    const orderItems = qualifiedIdentityTable(schema, 'commerce_order_items');
    const courseRevisions = qualifiedIdentityTable(schema, 'catalog_course_revisions');
    const attempts = qualifiedIdentityTable(schema, 'commerce_settlement_attempts');

    // A Cart item is a request. Reserve still needs to handle a missing Catalog course.
    await queryRunner.query(
      `CREATE TABLE ${cartItems} (
        id uuid CONSTRAINT pk_commerce_cart_items PRIMARY KEY,
        cart_id uuid NOT NULL,
        course_id uuid NOT NULL,
        quantity integer NOT NULL CHECK (quantity = 1),
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        version integer NOT NULL CHECK (version >= 0),
        CONSTRAINT uq_commerce_cart_items_cart_course UNIQUE (cart_id, course_id),
        CONSTRAINT fk_commerce_cart_items_cart FOREIGN KEY (cart_id)
          REFERENCES ${carts} (id) ON DELETE RESTRICT
      )`,
    );
    await queryRunner.query(
      `CREATE TABLE ${orderItems} (
        id uuid CONSTRAINT pk_commerce_order_items PRIMARY KEY,
        order_id uuid NOT NULL,
        course_id uuid NOT NULL,
        course_revision_id uuid NOT NULL,
        unit_price_minor_units integer NOT NULL CHECK (unit_price_minor_units >= 0),
        currency_code text NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
        quantity integer NOT NULL CHECK (quantity = 1),
        line_total_minor_units integer NOT NULL CHECK (line_total_minor_units = unit_price_minor_units),
        position integer NOT NULL CHECK (position >= 0),
        CONSTRAINT uq_commerce_order_items_order_course UNIQUE (order_id, course_id),
        CONSTRAINT fk_commerce_order_items_order FOREIGN KEY (order_id)
          REFERENCES ${orders} (id) ON DELETE RESTRICT,
        CONSTRAINT fk_commerce_order_items_course_revision FOREIGN KEY (course_id, course_revision_id)
          REFERENCES ${courseRevisions} (course_id, id) ON DELETE RESTRICT
      )`,
    );
    await queryRunner.query(
      `CREATE INDEX idx_commerce_settlement_attempts_reserved_expiry
       ON ${attempts} (expires_at) WHERE state = 'RESERVED'`,
    );
  }

  public async down(): Promise<void> {
    throw new Error('Commerce migrations are forward-only.');
  }
}
