import type { EntityManager } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import type {
  AttemptReservationExpiryCandidate,
  RepoCreateAttemptReservationInput,
  RepoCreateAttemptReservationResult,
  RepoFindAttemptReservationInput,
  RepoSelectExpiryCandidatesInput,
  RepoTransitionAttemptReservationInput,
  RepoTransitionAttemptReservationResult,
} from '../../../application/contracts/attempt-reservation.contracts';
import type { AttemptReservationRepositoryPort } from '../../../application/interfaces/attempt-reservation.repository.port';
import type { AttemptReservation } from '../../../domain/attempt-reservation.types';
import type { AttemptReservationRow } from '../entities/attempt-reservation.entity';
import type { AttemptReservationPersistenceMapper } from '../mappers/attempt-reservation.persistence-mapper';
import {
  isCommerceSettlementState,
  parseCommerceInstant,
} from '../mappers/commerce-persistence-values';
import {
  CommerceRoutingPersistenceMapper,
  type CommerceExpiryCandidateRow,
} from '../mappers/commerce-routing.persistence-mapper';
import { POSTGRES_INTEGER_MAX } from '../mappers/funding-account.persistence-mapper';
import { CommercePersistenceError, CommerceTransactionQuery } from './commerce-transaction-query';

/** Owns reservation rows and reads bounded nonlocking expiry hints. */
export class TypeOrmAttemptReservationRepository implements AttemptReservationRepositoryPort {
  private readonly sql: CommerceTransactionQuery;
  private readonly routingMapper = new CommerceRoutingPersistenceMapper();

  public constructor(
    manager: EntityManager,
    private readonly mapper: AttemptReservationPersistenceMapper,
  ) {
    this.sql = new CommerceTransactionQuery(manager);
  }

  public async create(
    input: RepoCreateAttemptReservationInput,
  ): Promise<RepoCreateAttemptReservationResult> {
    const table = `${this.sql.transactionSchema()}.commerce_attempt_reservations`;
    const reservation = this.mapper.toRow(input.reservation);
    const [row] = await this.sql.query<AttemptReservationRow[]>(
      `INSERT INTO ${table}
        (id, attempt_id, order_id, account_id, held_minor_units,
         state, reserved_at, captured_at, released_at, expired_at, origin_receipt_id, version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (attempt_id) DO NOTHING
       RETURNING *`,
      [
        reservation.id,
        reservation.attempt_id,
        reservation.order_id,
        reservation.account_id,
        reservation.held_minor_units,
        reservation.state,
        reservation.reserved_at,
        reservation.captured_at,
        reservation.released_at,
        reservation.expired_at,
        reservation.origin_receipt_id,
        reservation.version,
      ],
    );
    return row === undefined
      ? { kind: 'DUPLICATE' }
      : { kind: 'CREATED', reservation: this.mapper.toRecord(row) };
  }

  public async findLocked(
    input: RepoFindAttemptReservationInput,
  ): Promise<Nullable<AttemptReservation>> {
    const table = `${this.sql.transactionSchema()}.commerce_attempt_reservations`;
    const [row] = await this.sql.query<AttemptReservationRow[]>(
      `SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`,
      [input.reservationId],
    );
    return row === undefined ? null : this.mapper.toRecord(row);
  }

  public async selectExpiryCandidates(
    input: RepoSelectExpiryCandidatesInput,
  ): Promise<ReadonlyArray<AttemptReservationExpiryCandidate>> {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100) {
      throw new CommercePersistenceError('Commerce expiry selection limit is invalid.');
    }
    const selectionBefore = parseCommerceInstant(input.selectionBefore);
    const after = input.after === undefined ? null : parseCommerceInstant(input.after.expiresAt);
    const schema = this.sql.schema();

    // Admit distinct due reservations with valid bindings before expanding any OrderItems.
    const rows = await this.sql.query<CommerceExpiryCandidateRow[]>(
      `WITH expiry_candidates AS (
         SELECT purchase.id AS order_id, purchase.actor_id, attempt.id AS attempt_id,
                reservation.id AS reservation_id, account.id AS account_id,
                origin.id AS origin_receipt_id, reservation.state AS reservation_state,
                attempt.state AS attempt_state, attempt.expires_at
         FROM ${schema}.commerce_settlement_attempts AS attempt
         JOIN ${schema}.commerce_orders AS purchase ON purchase.id = attempt.order_id
         JOIN ${schema}.commerce_attempt_reservations AS reservation
           ON reservation.attempt_id = attempt.id AND reservation.order_id = purchase.id
           AND reservation.held_minor_units = purchase.total_minor_units
         JOIN ${schema}.commerce_funding_accounts AS account
           ON account.id = reservation.account_id AND account.actor_id = purchase.actor_id
           AND account.currency_code = purchase.currency_code
         JOIN ${schema}.commerce_receipts AS origin
           ON origin.id = reservation.origin_receipt_id AND origin.actor_id = purchase.actor_id
           AND origin.operation = 'RESERVE'
         WHERE purchase.status = 'RESERVED' AND attempt.state = 'RESERVED'
           AND reservation.state = 'RESERVED' AND attempt.expires_at <= $1
           AND ($3::timestamptz IS NULL OR (attempt.expires_at, reservation.id) > ($3, $4::uuid))
         ORDER BY attempt.expires_at, reservation.id
         LIMIT $2
       )
       SELECT candidate.*, item.id AS order_item_id, item.course_id AS item_course_id,
              item.course_revision_id AS item_course_revision_id
       FROM expiry_candidates AS candidate
       LEFT JOIN ${schema}.commerce_order_items AS item ON item.order_id = candidate.order_id
       ORDER BY candidate.expires_at, candidate.reservation_id, item.position, item.id`,
      [selectionBefore, input.limit, after, input.after?.reservationId ?? null],
    );
    return this.routingMapper.toExpiryCandidates(rows, input.includeOrderItemIds ?? false);
  }

  public async transition(
    input: RepoTransitionAttemptReservationInput,
  ): Promise<RepoTransitionAttemptReservationResult> {
    const table = `${this.sql.transactionSchema()}.commerce_attempt_reservations`;
    const reservation = await this.findLocked(input);
    if (reservation === null) return { kind: 'MISSING' };
    if (
      reservation.state !== 'RESERVED' ||
      input.fromState !== 'RESERVED' ||
      !isCommerceSettlementState(input.toState) ||
      input.toState === 'RESERVED'
    ) {
      return { kind: 'ILLEGAL_STATE' };
    }
    if (reservation.version !== input.expectedVersion) return { kind: 'VERSION_MISMATCH' };
    if (reservation.version === POSTGRES_INTEGER_MAX) throw new CommercePersistenceError();

    const updated = await this.sql.updateOne<AttemptReservationRow>(
      `UPDATE ${table}
       SET state = $2,
           captured_at = CASE WHEN $2 = 'CAPTURED' THEN $3 ELSE captured_at END,
           released_at = CASE WHEN $2 = 'RELEASED' THEN $3 ELSE released_at END,
           expired_at = CASE WHEN $2 = 'EXPIRED' THEN $3 ELSE expired_at END,
           version = version + 1
       WHERE id = $1 AND state = 'RESERVED' AND version = $4 AND version < $5
       RETURNING *`,
      [
        input.reservationId,
        input.toState,
        parseCommerceInstant(input.at),
        input.expectedVersion,
        POSTGRES_INTEGER_MAX,
      ],
    );
    return { kind: 'TRANSITIONED', reservation: this.mapper.toRecord(updated) };
  }
}
