import { randomUUID } from 'node:crypto';

import type { EntityManager } from 'typeorm';

import type { CommerceOutboxEvent } from '../../src/modules/commerce/domain/commerce-outbox-event.types';
import { CommerceOutboxEventPersistenceMapper } from '../../src/modules/commerce/infrastructure/persistence/mappers/commerce-outbox-event.persistence-mapper';
import { TypeOrmCommerceOutboxEventRepository } from '../../src/modules/commerce/infrastructure/persistence/repositories/typeorm-commerce-outbox-event.repository';
import {
  accountSeed,
  admitReceipt,
  completeReceipt,
  FundingLedgerFixture,
  purchaseGraph,
  reserveSuccess,
} from './commerce-funding-ledger.fixture';

interface DispatchEventState {
  readonly state: string;
  readonly ownerToken: string | null;
  readonly leaseExpiresAt: Date | null;
  readonly attemptCount: number;
  readonly nextAttemptAt: Date;
  readonly deliveredAt: Date | null;
  readonly permanentFailureCode: string | null;
  readonly lastFailureCode: string | null;
  readonly version: number;
}

interface DispatchDeliveryRow {
  readonly id: string;
  readonly outboxEventId: string;
  readonly dedupeKey: string;
  readonly payloadDigest: string;
  readonly deliveredAt: Date;
}

interface ClockRow {
  readonly now: Date;
}

export function shiftDispatchTime(at: string, milliseconds: number): string {
  return new Date(Date.parse(at) + milliseconds).toISOString();
}

export class SyntheticDispatchFixture {
  public readonly outboxTable: string;
  public readonly deliveriesTable: string;

  public constructor(public readonly database: FundingLedgerFixture) {
    this.outboxTable = `"${database.schemaName}".commerce_outbox_events`;
    this.deliveriesTable = `"${database.schemaName}".synthetic_notification_deliveries`;
  }

  public async clock(): Promise<string> {
    return this.database.withFreshObserver(async (runner) => {
      const [row] = await runner.manager.query<ClockRow[]>('SELECT clock_timestamp() AS now');
      if (row === undefined) throw new Error('Expected an independent PostgreSQL clock sample.');
      return row.now.toISOString();
    });
  }

  public async event(now: string): Promise<CommerceOutboxEvent> {
    const account = accountSeed(80, 0, 20);
    const cartId = await this.database.seedCart(account.actorId);
    const graph = purchaseGraph(account, cartId, 20);
    await this.database.source.transaction(async (manager) => {
      await this.database.insertAccount(manager, account);
      await this.database.insertOrderAndAttempt(manager, graph);
      await admitReceipt(manager, graph.receipt);
      await completeReceipt(manager, graph.receipt, reserveSuccess(graph));
      await this.database.insertReservation(manager, graph);
      await manager.query(
        `UPDATE ${this.database.table('commerce_orders')}
         SET status = 'CAPTURED', updated_at = $2, version = 2 WHERE id = $1`,
        [graph.orderId, now],
      );
      await manager.query(
        `UPDATE ${this.database.table('commerce_settlement_attempts')}
         SET state = 'CAPTURED', captured_at = $2, version = 2 WHERE id = $1`,
        [graph.attemptId, now],
      );
      await manager.query(
        `UPDATE ${this.database.table('commerce_attempt_reservations')}
         SET state = 'CAPTURED', captured_at = $2, version = 2 WHERE id = $1`,
        [graph.reservationId, now],
      );
    });
    const id = randomUUID();
    return {
      id,
      orderId: graph.orderId,
      dedupeKey: id,
      payloadVersion: 1,
      payload: {
        schemaVersion: 1,
        eventId: id,
        orderId: graph.orderId,
        actorId: account.actorId,
        currencyCode: 'USD',
        totalMinorUnits: graph.amount,
        capturedAt: now,
      },
      state: 'PENDING',
      ownerToken: null,
      leaseExpiresAt: null,
      attemptCount: 0,
      nextAttemptAt: now,
      deliveredAt: null,
      permanentFailureCode: null,
      lastFailureCode: null,
      createdAt: now,
      updatedAt: now,
      version: 1,
    };
  }

  public async insert(manager: EntityManager, event: CommerceOutboxEvent): Promise<void> {
    await expect(this.outbox(manager).insert({ event })).resolves.toMatchObject({
      kind: 'INSERTED',
    });
  }

  public async commit(event: CommerceOutboxEvent): Promise<void> {
    await this.database.source.transaction(async (manager) => this.insert(manager, event));
  }

  public outbox(manager: EntityManager): TypeOrmCommerceOutboxEventRepository {
    return new TypeOrmCommerceOutboxEventRepository(
      manager,
      new CommerceOutboxEventPersistenceMapper(),
    );
  }

  public async state(eventId: string): Promise<DispatchEventState[]> {
    return this.database.withFreshObserver((runner) =>
      runner.manager.query<DispatchEventState[]>(
        `SELECT state, owner_token AS "ownerToken", lease_expires_at AS "leaseExpiresAt",
                attempt_count AS "attemptCount", next_attempt_at AS "nextAttemptAt",
                delivered_at AS "deliveredAt", permanent_failure_code AS "permanentFailureCode",
                last_failure_code AS "lastFailureCode", version
         FROM ${this.outboxTable} WHERE id = $1`,
        [eventId],
      ),
    );
  }

  public async deliveries(eventId: string): Promise<DispatchDeliveryRow[]> {
    return this.database.withFreshObserver((runner) =>
      runner.manager.query<DispatchDeliveryRow[]>(
        `SELECT id, outbox_event_id AS "outboxEventId", dedupe_key AS "dedupeKey",
                payload_digest AS "payloadDigest", delivered_at AS "deliveredAt"
         FROM ${this.deliveriesTable} WHERE outbox_event_id = $1`,
        [eventId],
      ),
    );
  }

  public async settlement(event: CommerceOutboxEvent): Promise<unknown> {
    const db = this.database;
    const schema = `"${db.schemaName}"`;
    return db.withFreshObserver((runner) =>
      runner.manager.query(
        `SELECT row_to_json(o) AS "order", row_to_json(a) AS attempt,
                row_to_json(r) AS reservation, row_to_json(f) AS funding,
                row_to_json(receipt) AS "reserveReceipt",
                (SELECT count(*)::integer FROM ${db.table('commerce_receipts')} WHERE actor_id = o.actor_id) AS "receipts",
                (SELECT count(*)::integer FROM ${schema}.learning_enrollments) AS "enrollments",
                (SELECT count(*)::integer FROM ${schema}.catalog_media_binding_seals) AS "seals",
                (SELECT count(*)::integer FROM ${schema}.catalog_media_bindings) AS "bindings",
                (SELECT count(*)::integer FROM ${schema}.media_source_associations) AS "mediaSources",
                (SELECT count(*)::integer FROM ${schema}.media_file_operations) AS "mediaOperations"
           FROM ${db.table('commerce_orders')} o
           JOIN ${db.table('commerce_settlement_attempts')} a ON a.order_id = o.id
           JOIN ${db.table('commerce_attempt_reservations')} r ON r.attempt_id = a.id
           JOIN ${db.table('commerce_funding_accounts')} f ON f.id = r.account_id
           JOIN ${db.table('commerce_receipts')} receipt ON receipt.id = r.origin_receipt_id
          WHERE o.id = $1`,
        [event.orderId],
      ),
    );
  }

  public async clearDispatchRows(): Promise<void> {
    // The established harness provisions a private schema for this suite.
    await this.database.source.transaction(async (manager) => {
      await manager.query(`DELETE FROM ${this.deliveriesTable}`);
      await manager.query(`DELETE FROM ${this.outboxTable}`);
    });
  }
}
