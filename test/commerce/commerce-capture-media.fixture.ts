import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import type { INestApplication } from '@nestjs/common';
import type { Response } from 'supertest';
import type { EntityManager } from 'typeorm';

import {
  insertBindingCourse,
  insertMediaAssociation,
  newBindingLesson,
  type BindingCourse,
  type BindingDatabase,
} from '../catalog/catalog-media-binding.fixture';
import {
  addCourse,
  reserveCurrentCart,
  signIn,
  type ActorSession,
  type TerminalDatabase,
} from './commerce-terminal.fixture';

export interface CaptureOrder {
  readonly actor: ActorSession;
  readonly orderId: string;
  readonly reservationId: string;
  readonly revisions: readonly string[];
}
export interface CaptureItemRow {
  readonly id: string;
  readonly course_id: string;
  readonly course_revision_id: string;
}
interface DatabaseConnection {
  readonly pid: number;
  readonly isolation: string;
}
interface LockEdge {
  readonly query: string;
}
type FixtureMedia = 'TEXT' | 'VIDEO';
interface CaptureGraph {
  readonly order_row: unknown;
  readonly attempt: unknown;
  readonly reservation: unknown;
  readonly funding: unknown;
  readonly receipts: unknown;
  readonly enrollments: unknown;
  readonly bindings: unknown;
  readonly seals: unknown;
  readonly outbox: unknown;
  readonly deliveries: unknown;
}

export function bindingDatabase(database: TerminalDatabase): BindingDatabase {
  return {
    source: database.source,
    schema: `"${database.schemaName}"`,
    close: (): Promise<void> => database.stop(),
  };
}

export async function insertCaptureMediaCourse(
  database: TerminalDatabase,
  media: FixtureMedia = 'TEXT',
): Promise<BindingCourse> {
  const fixture = bindingDatabase(database);
  const target = await insertBindingCourse(fixture, [newBindingLesson(media)]);
  await insertMediaAssociation(fixture, target, target.lesson);
  // The Catalog-only test seed creates publication history but has no Commerce listing.
  await fixture.source.transaction(async (manager) => {
    await manager.query(
      `INSERT INTO ${fixture.schema}.catalog_course_public_listings (course_id, publication_history_id)
       SELECT course_id, id FROM ${fixture.schema}.catalog_course_publication_history
       WHERE course_id = $1 AND published_revision_id = $2`,
      [target.courseId, target.catalogSnapshotId],
    );
    await manager.query(
      `INSERT INTO ${fixture.schema}.catalog_course_public_visibility_states
       (course_id, listing_state, listing_reason, restriction_scope, restriction_reason,
        course_version, marker_history_id, source_kind)
       SELECT course_id, 'LISTED', 'NONE', 'NONE', 'NONE', 1, publication_history_id, 'INITIAL_MARKER'
       FROM ${fixture.schema}.catalog_course_public_listings WHERE course_id = $1`,
      [target.courseId],
    );
  });
  return target;
}

export async function reserveCapture(
  database: TerminalDatabase,
  app: INestApplication,
  course: BindingCourse,
): Promise<CaptureOrder> {
  const paid = await database.currentCart.publish(25);
  const actor = await signIn(app);
  await database.currentCart.fund(actor.id, 100);
  const courseIds = [course.courseId, paid.courseId].sort();
  for (const courseId of [...courseIds].reverse()) {
    await addCourse(app, actor, courseId).expect(201);
  }
  const reserved = await reserveCurrentCart(app, actor);
  expect(reserved.status).toBe(201);
  const orderId: unknown = reserved.body.data.orderId;
  const reservationId: unknown = reserved.body.data.reservationId;
  if (typeof orderId !== 'string' || typeof reservationId !== 'string') {
    throw new Error('Reserve control returned no order and reservation IDs.');
  }
  const items = await captureItems(database, orderId);
  expect(items.map((item) => item.course_id)).toEqual(courseIds);
  const revisions = items.map((item) => item.course_revision_id);
  expect(revisions).toEqual(
    courseIds.map((id) =>
      id === course.courseId ? course.catalogSnapshotId : paid.courseRevisionId,
    ),
  );
  return { actor, orderId, reservationId, revisions };
}

export function captureItems(
  database: TerminalDatabase,
  orderId: string,
): Promise<CaptureItemRow[]> {
  return database.withFreshObserver((runner) =>
    runner.query(
      `SELECT id, course_id, course_revision_id FROM "${database.schemaName}".commerce_order_items
       WHERE order_id = $1 ORDER BY course_id, course_revision_id`,
      [orderId],
    ),
  );
}

/** Models a stored two-item order whose historical position order differs from Catalog lock order. */
export async function arrangeNoncanonicalStoredOrder(
  database: TerminalDatabase,
  order: CaptureOrder,
): Promise<void> {
  const schema = `"${database.schemaName}"`;
  await database.source.transaction(async (manager) => {
    await manager.query(
      `UPDATE ${schema}.commerce_order_items SET position = 1 - position WHERE order_id = $1`,
      [order.orderId],
    );
    await manager.query(
      `UPDATE ${schema}.commerce_receipts r
       SET frozen_payload_json = jsonb_set(r.frozen_payload_json::jsonb, '{items}',
          jsonb_build_array(r.frozen_payload_json::jsonb #> '{items,1}',
                            r.frozen_payload_json::jsonb #> '{items,0}'))::text
       FROM ${schema}.commerce_attempt_reservations ar
       WHERE ar.id = $1 AND ar.origin_receipt_id = r.id`,
      [order.reservationId],
    );
    const stored: unknown = await manager.query(
      `SELECT course_revision_id FROM ${schema}.commerce_order_items
       WHERE order_id = $1 ORDER BY position, id`,
      [order.orderId],
    );
    expect(stored).toEqual(
      [...order.revisions].reverse().map((id) => ({ course_revision_id: id })),
    );
  });
}

export async function observeCapture(
  database: TerminalDatabase,
  order: CaptureOrder,
  revisions: readonly string[] = order.revisions,
): Promise<CaptureGraph> {
  const schema = `"${database.schemaName}"`;
  const graph: CaptureGraph[] = await database.withFreshObserver((runner) =>
    runner.query(
      `SELECT
       (SELECT to_jsonb(r) FROM ${schema}.commerce_orders r WHERE id = $1) AS order_row,
       (SELECT to_jsonb(r) FROM ${schema}.commerce_settlement_attempts r WHERE order_id = $1) AS attempt,
       (SELECT to_jsonb(r) FROM ${schema}.commerce_attempt_reservations r WHERE id = $2) AS reservation,
       (SELECT to_jsonb(r) FROM ${schema}.commerce_funding_accounts r WHERE actor_id = $3) AS funding,
       (SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY id), '[]') FROM ${schema}.commerce_receipts r WHERE actor_id = $3) AS receipts,
       (SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY acquisition_id), '[]') FROM ${schema}.learning_enrollments r WHERE captured_order_id = $1) AS enrollments,
       (SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY catalog_snapshot_id, stable_lesson_id), '[]') FROM ${schema}.catalog_media_bindings r WHERE catalog_snapshot_id = ANY($4::uuid[])) AS bindings,
       (SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY catalog_snapshot_id), '[]') FROM ${schema}.catalog_media_binding_seals r WHERE catalog_snapshot_id = ANY($4::uuid[])) AS seals,
       (SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY id), '[]') FROM ${schema}.commerce_outbox_events r WHERE order_id = $1) AS outbox,
       (SELECT coalesce(jsonb_agg(to_jsonb(d) ORDER BY d.id), '[]') FROM ${schema}.synthetic_notification_deliveries d JOIN ${schema}.commerce_outbox_events o ON o.id = d.outbox_event_id WHERE o.order_id = $1) AS deliveries`,
      [order.orderId, order.reservationId, order.actor.id, revisions],
    ),
  );
  const durable = graph[0];
  if (durable === undefined) throw new Error('Expected fresh observer graph.');
  return durable;
}

export async function seedRevokedEnrollment(
  database: TerminalDatabase,
  order: CaptureOrder,
  capturedAt: string,
): Promise<void> {
  const [item] = await captureItems(database, order.orderId);
  if (item === undefined) throw new Error('Expected immutable order item for revoked control.');
  await database.source.query(
    `INSERT INTO "${database.schemaName}".learning_enrollments
      (enrollment_id, acquisition_id, learner_id, course_id, acquired_course_revision_id,
       captured_order_id, captured_attempt_reservation_id, captured_at, status,
       revocation_source_order_id, revocation_source_event_id, revoked_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'REVOKED',$9,$10,$8)`,
    [
      randomUUID(),
      item.id,
      order.actor.id,
      item.course_id,
      item.course_revision_id,
      order.orderId,
      order.reservationId,
      capturedAt,
      randomUUID(),
      randomUUID(),
    ],
  );
}

export async function connectionOf(manager: EntityManager): Promise<DatabaseConnection> {
  const rows = await manager.query<DatabaseConnection[]>(
    "SELECT pg_backend_pid() AS pid, current_setting('transaction_isolation') AS isolation",
  );
  const connection = rows[0];
  if (connection === undefined) throw new Error('Expected real PostgreSQL connection.');
  expect(manager.queryRunner?.isTransactionActive).toBe(true);
  expect(connection.isolation).toBe('read committed');
  return connection;
}

export async function expectCourseBlocking(
  database: TerminalDatabase,
  waiter: number,
  blocker: number,
): Promise<void> {
  await expectPostgresBlocking(
    database,
    waiter,
    blocker,
    /catalog_courses[\s\S]+FOR (?:NO KEY )?UPDATE/iu,
  );
}

export async function expectSealBlocking(
  database: TerminalDatabase,
  waiter: number,
  blocker: number,
): Promise<void> {
  await expectPostgresBlocking(
    database,
    waiter,
    blocker,
    /catalog_media_binding_seals[\s\S]+FOR UPDATE/iu,
  );
}

async function expectPostgresBlocking(
  database: TerminalDatabase,
  waiter: number,
  blocker: number,
  statement: RegExp,
): Promise<void> {
  expect(waiter).not.toBe(blocker);
  await database.withFreshObserver(async (observer) => {
    const deadline = Date.now() + 8_000;
    do {
      const edges: LockEdge[] = await observer.query(
        "SELECT query FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock' AND $2 = ANY(pg_blocking_pids(pid))",
        [waiter, blocker],
      );
      if (edges[0] !== undefined) {
        expect(edges[0].query).toMatch(statement);
        return;
      }
      await delay(20);
    } while (Date.now() < deadline);
    throw new Error(
      `The separate capture connection did not wait at the expected lock ${statement}.`,
    );
  });
}

export function expectOpaqueFailure(response: Response): void {
  expect(response.status).toBe(500);
  expect(response.headers['content-type']).toMatch(/^application\/problem\+json/u);
  expect(response.body).toStrictEqual({
    type: 'about:blank',
    title: 'Internal Server Error',
    status: 500,
    detail: 'An unexpected error occurred.',
    code: 'INTERNAL_ERROR',
    requestId: expect.any(String),
  });
}
