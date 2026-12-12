import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import type { Response, Test } from 'supertest';
import type { DataSource, QueryRunner } from 'typeorm';

import {
  TypeOrmCatalogAuthoringRepository,
  TypeOrmCatalogPublicVisibilityRepository,
} from '../../src/modules/catalog/infrastructure/persistence/repositories/typeorm-catalog-authoring.repository';
import {
  prepareAcceptedCatalogInitial,
  publishCatalogInitial,
} from '../fixtures/catalog-publication-lock.fixture';
import { accountSeed } from './commerce-funding-ledger.fixture';

export const reserveDurationMs = 30 * 60 * 1000;

interface CourseSnapshot {
  readonly courseId: string;
  readonly courseRevisionId: string;
  readonly price: number;
  readonly ownerId: string;
}

interface CartRow {
  readonly id: string;
  readonly version: number;
}

interface CartMember {
  readonly course_id: string;
}

interface StoredReceipt {
  readonly id: string;
  readonly frozen_payload_json: string | null;
}

interface BlockingWaiter {
  readonly pid: number;
}

type ReceiptFixture = 'different operation' | 'different fingerprint' | 'busy' | 'corrupt';
type TerminalTimestampField = 'capturedAt' | 'releasedAt' | 'expiredAt';

export class CurrentCartDatabase {
  public constructor(
    public readonly source: DataSource,
    public readonly schemaName: string,
  ) {}

  public cartRows(actorId: string): Promise<CartRow[]> {
    return this.source.query(
      `SELECT id, version FROM "${this.schemaName}".commerce_carts WHERE actor_id = $1`,
      [actorId],
    );
  }

  public memberIds(actorId: string): Promise<CartMember[]> {
    return this.source.query(
      `SELECT item.course_id FROM "${this.schemaName}".commerce_cart_items item
       JOIN "${this.schemaName}".commerce_carts cart ON cart.id = item.cart_id
       WHERE cart.actor_id = $1 ORDER BY item.course_id`,
      [actorId],
    );
  }

  public receiptRows(actorId: string): Promise<StoredReceipt[]> {
    return this.source.query(
      `SELECT * FROM "${this.schemaName}".commerce_receipts WHERE actor_id = $1 ORDER BY id`,
      [actorId],
    );
  }

  public async injectFrozenReserveTerminalTimestamp(
    receiptId: string,
    field: TerminalTimestampField,
    timestamp: string,
  ): Promise<void> {
    const rows: unknown = await this.source.query(
      `WITH changed AS (
        UPDATE "${this.schemaName}".commerce_receipts
        SET frozen_payload_json = jsonb_set(frozen_payload_json::jsonb, $2::text[],
          to_jsonb($3::text), false)::text
        WHERE id = $1 AND operation = 'RESERVE' AND state = 'COMPLETED'
          AND frozen_payload_json::jsonb ->> 'kind' = 'RESERVE_SUCCESS'
          AND frozen_payload_json::jsonb #> $2::text[] = 'null'::jsonb
        RETURNING frozen_payload_json::jsonb #>> $2::text[] AS terminal_timestamp
      )
      SELECT terminal_timestamp FROM changed`,
      [receiptId, ['reservation', field], timestamp],
    );
    expect(rows).toEqual([{ terminal_timestamp: timestamp }]);
  }

  public async seedReceipt(
    actorId: string,
    key: string,
    kind: ReceiptFixture,
    marker: string,
  ): Promise<void> {
    const fingerprint =
      kind === 'different fingerprint' ? randomBytes(32).toString('hex') : canonicalHash(actorId);
    const table = `"${this.schemaName}".commerce_receipts`;
    const operation = kind === 'different operation' ? 'PROVISION' : 'RESERVE';
    const payload = receiptPayload(kind, marker);
    await this.source.transaction(async (manager) => {
      const state = kind === 'busy' ? 'PENDING' : 'COMPLETED';
      if (kind === 'busy') {
        // Exercise the defensive legacy state while preserving the normal commit invariant.
        await manager.query(
          `ALTER TABLE ${table} DISABLE TRIGGER trg_commerce_receipts_require_completed`,
        );
      }
      await manager.query(
        `INSERT INTO ${table}
         (id, actor_id, idempotency_key, operation, request_fingerprint, state,
          frozen_payload_json, created_at, completed_at, version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now(),
           CASE WHEN $6 = 'COMPLETED' THEN now() ELSE NULL END, 1)`,
        [randomUUID(), actorId, key, operation, fingerprint, state, payload],
      );
      if (kind === 'busy') {
        await manager.query(
          `ALTER TABLE ${table} ENABLE TRIGGER trg_commerce_receipts_require_completed`,
        );
      }
    });
  }

  public async publish(price: number): Promise<CourseSnapshot> {
    const initial = await prepareAcceptedCatalogInitial(this.source, this.schemaName, price);
    const courseRevisionId = await publishCatalogInitial(this.source, initial);
    return { courseId: initial.courseId, courseRevisionId, price, ownerId: initial.ownerId };
  }

  public async publishEuro(price: number): Promise<CourseSnapshot> {
    const ownerId = await this.insertCatalogActor();
    const moderatorId = await this.insertCatalogActor();
    return this.source.transaction(async (manager) => {
      const catalog = new TypeOrmCatalogAuthoringRepository(manager);
      const course = await catalog.createInitial({
        actorId: ownerId,
        snapshot: {
          title: 'Euro priced course',
          description: null,
          priceAmount: price,
          priceCurrency: 'EUR',
          lessons: [{ title: 'Lesson', order: 0, contentProvenanceId: null }],
        },
      });
      const revisionId = course.currentInitialCandidateId;
      if (revisionId === null) throw new Error('Expected initial candidate.');
      const selection = { actorId: ownerId, courseId: course.courseId, revisionId };
      expect(await catalog.submitInitial(selection)).toMatchObject({ kind: 'submitted' });
      expect(
        await catalog.reviewInitial({
          ...selection,
          actorId: moderatorId,
          decision: 'ACCEPT',
          resolvedClassification: null,
          reason: null,
        }),
      ).toMatchObject({ kind: 'reviewed' });
      const published = await catalog.publishInitial({
        ...selection,
        actorId: moderatorId,
        expectedCourseVersion: 0,
      });
      if (published.kind !== 'published') throw new Error('Expected initial publication.');
      return {
        courseId: course.courseId,
        courseRevisionId: published.publication.publishedRevisionId,
        price,
        ownerId,
      };
    });
  }

  private async insertCatalogActor(): Promise<string> {
    const id = randomUUID();
    await this.source.query(
      `INSERT INTO "${this.schemaName}".identity_users
         (id, normalized_email, password_hash, created_at, updated_at)
       VALUES ($1, $2, 'test-hash', now(), now())`,
      [id, `catalog-actor-${id}@example.test`],
    );
    return id;
  }

  public async changeVisibility(course: CourseSnapshot, restrict: boolean): Promise<void> {
    await this.source.transaction(async (manager) => {
      const visibility = new TypeOrmCatalogPublicVisibilityRepository(manager);
      expect(
        await visibility.change({
          actorId: course.ownerId,
          courseId: course.courseId,
          action: restrict ? 'RESTRICT_WHOLE_COURSE' : 'UNLIST',
          expectedCourseVersion: 1,
          restrictionReason: restrict ? 'DANGEROUS_OR_RIGHTS' : null,
          affectedStableLessonIds: [],
        }),
      ).toMatchObject({ kind: 'visibility_changed' });
    });
  }

  public async changeCatalogPointer(courseId: string): Promise<void> {
    await this.source.query(
      `UPDATE "${this.schemaName}".catalog_courses
       SET current_published_revision_id = NULL WHERE id = $1`,
      [courseId],
    );
  }

  public async replaceWithMissingCourse(actorId: string, existingCourseId: string): Promise<void> {
    await this.source.query(
      `UPDATE "${this.schemaName}".commerce_cart_items item SET course_id = $1
       FROM "${this.schemaName}".commerce_carts cart
       WHERE cart.actor_id = $2 AND item.cart_id = cart.id AND item.course_id = $3`,
      [randomUUID(), actorId, existingCourseId],
    );
  }

  public async fund(actorId: string, amount: number, currencyCode = 'USD'): Promise<void> {
    const seed = { ...accountSeed(amount), actorId, currencyCode };
    await this.source.query(
      `INSERT INTO "${this.schemaName}".commerce_funding_accounts
         (id, actor_id, currency_code, initial_minor_units, available_minor_units,
          held_minor_units, captured_minor_units, created_at, updated_at, version)
       VALUES ($1, $2, $3, $4, $4, 0, 0, $5, $6, 1)`,
      [seed.id, actorId, currencyCode, amount, seed.createdAt, seed.updatedAt],
    );
  }

  public businessState(actorId: string): Promise<unknown> {
    const schema = `"${this.schemaName}"`;
    return this.source.query(
      `SELECT
        (SELECT jsonb_agg(cart ORDER BY cart.id) FROM ${schema}.commerce_carts cart WHERE cart.actor_id = $1) AS carts,
        (SELECT jsonb_agg(item ORDER BY item.id) FROM ${schema}.commerce_cart_items item
         JOIN ${schema}.commerce_carts cart ON cart.id = item.cart_id WHERE cart.actor_id = $1) AS cart_items,
        (SELECT jsonb_agg(account ORDER BY account.id) FROM ${schema}.commerce_funding_accounts account
         WHERE account.actor_id = $1) AS accounts,
        (SELECT count(*) FROM ${schema}.commerce_orders) AS orders,
        (SELECT count(*) FROM ${schema}.commerce_order_items) AS order_items,
        (SELECT count(*) FROM ${schema}.commerce_settlement_attempts) AS attempts,
        (SELECT count(*) FROM ${schema}.commerce_attempt_reservations) AS reservations,
        (SELECT count(*) FROM ${schema}.learning_enrollments) AS enrollments,
        (SELECT count(*) FROM ${schema}.commerce_outbox_events) AS outbox,
        (SELECT count(*) FROM ${schema}.synthetic_notification_deliveries) AS deliveries`,
      [actorId],
    );
  }

  public async expectReservedGraph(
    actorId: string,
    response: Response,
    itemCount: number,
    available: number,
    held: number,
  ): Promise<void> {
    const schema = `"${this.schemaName}"`;
    const result = response.body.data;
    const rows: unknown = await this.source.query(
      `SELECT o.id AS order_id, o.currency_code, o.total_minor_units, o.status,
              a.state AS attempt_state, a.expires_at, r.id AS reservation_id,
              r.state AS reservation_state, r.held_minor_units,
              r.reserved_at, r.captured_at, r.released_at, r.expired_at,
              o.created_at, o.updated_at, receipt.created_at AS receipt_started_at,
              receipt.completed_at AS receipt_completed_at,
              f.available_minor_units, f.captured_minor_units, f.initial_minor_units,
              (SELECT count(*)::int FROM ${schema}.commerce_order_items WHERE order_id = o.id) AS item_count,
              (SELECT count(*)::int FROM ${schema}.learning_enrollments) AS enrollments,
              (SELECT count(*)::int FROM ${schema}.commerce_outbox_events) AS outbox,
              (SELECT count(*)::int FROM ${schema}.synthetic_notification_deliveries) AS deliveries
       FROM ${schema}.commerce_orders o
       JOIN ${schema}.commerce_settlement_attempts a ON a.order_id = o.id
       JOIN ${schema}.commerce_attempt_reservations r ON r.order_id = o.id AND r.attempt_id = a.id
       JOIN ${schema}.commerce_funding_accounts f ON f.id = r.account_id AND f.actor_id = o.actor_id
       JOIN ${schema}.commerce_receipts receipt ON receipt.id = r.origin_receipt_id
       WHERE o.actor_id = $1`,
      [actorId],
    );
    const expiresAt = new Date(result.expiresAt);
    const reservedAt = new Date(expiresAt.getTime() - reserveDurationMs);
    expect(rows).toEqual([
      {
        order_id: result.orderId,
        reservation_id: result.reservationId,
        currency_code: 'USD',
        total_minor_units: held,
        status: 'RESERVED',
        attempt_state: 'RESERVED',
        reservation_state: 'RESERVED',
        expires_at: expiresAt,
        reserved_at: reservedAt,
        created_at: reservedAt,
        updated_at: reservedAt,
        receipt_started_at: expect.any(Date),
        receipt_completed_at: expect.any(Date),
        captured_at: null,
        released_at: null,
        expired_at: null,
        available_minor_units: available,
        held_minor_units: held,
        captured_minor_units: 0,
        initial_minor_units: available + held,
        item_count: itemCount,
        enrollments: 0,
        outbox: 0,
        deliveries: 0,
      },
    ]);
    await expect(
      this.source.query(
        `SELECT course_id AS "courseId", course_revision_id AS "courseRevisionId",
              unit_price_minor_units AS "unitPriceMinorUnits", currency_code AS "currencyCode",
              quantity, line_total_minor_units AS "lineTotalMinorUnits"
       FROM ${schema}.commerce_order_items WHERE order_id = $1 ORDER BY position`,
        [result.orderId],
      ),
    ).resolves.toEqual(result.items);
  }

  public async awaitBlocked(blockerPid: number, table: string): Promise<number> {
    const deadline = Date.now() + 7_000;
    while (Date.now() < deadline) {
      const rows = await this.source.query<BlockingWaiter[]>(
        `SELECT pid FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'
           AND $1 = ANY(pg_blocking_pids(pid)) AND query ILIKE $2`,
        [blockerPid, `%${table}%`],
      );
      if (rows[0] !== undefined) return rows[0].pid;
      await delay(25);
    }
    throw new Error(`Expected a PostgreSQL connection blocked by PID ${blockerPid} on ${table}.`);
  }

  public async whileCartLocked(actorId: string, operation: () => Test): Promise<Response> {
    const runner: QueryRunner = this.source.createQueryRunner();
    try {
      await runner.connect();
      await runner.startTransaction();
      await expect(
        runner.query(
          `SELECT id FROM "${this.schemaName}".commerce_carts WHERE actor_id = $1 FOR UPDATE`,
          [actorId],
        ),
      ).resolves.toHaveLength(1);
      return await operation().timeout({ deadline: 6_000 });
    } finally {
      try {
        if (runner.isTransactionActive) await runner.rollbackTransaction();
      } finally {
        await runner.release();
      }
    }
  }
}

export function canonicalHash(actorId: string): string {
  return createHash('sha256')
    .update(JSON.stringify({ operation: 'RESERVE', actorId: actorId.toLowerCase() }))
    .digest('hex');
}

function receiptPayload(kind: ReceiptFixture, marker: string): string | null {
  if (kind === 'busy') return null;
  if (kind === 'corrupt') return JSON.stringify({ kind: marker });
  if (kind === 'different operation') {
    return JSON.stringify({
      kind: 'PROVISION_PROBLEM',
      status: 409,
      code: 'account_already_exists',
    });
  }
  return JSON.stringify({ kind: 'RESERVE_PROBLEM', status: 404, code: 'cart_not_found' });
}
