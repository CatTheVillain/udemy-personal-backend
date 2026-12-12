import type { EntityManager } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import type {
  ClaimedOutboxDispatchEvent,
  RepoCheckOutboxLeaseInput,
  RepoClaimDueOutboxInput,
  RepoClaimDueOutboxResult,
  RepoInsertOutboxInput,
  RepoInsertOutboxResult,
  RepoMarkOutboxDeliveredInput,
  RepoMarkOutboxFailureInput,
  RepoMarkOutboxResult,
  RepoRecoverExpiredOutboxLeasesInput,
  RepoRecoverExpiredOutboxLeasesResult,
} from '../../../application/contracts/commerce-outbox-event.contracts';
import type { CommerceOutboxEventRepositoryPort } from '../../../application/interfaces/commerce-outbox-event.repository.port';
import type { CommerceOutboxEventMetadata } from '../../../domain/commerce-outbox-event.types';
import type { CommerceOutboxEventRow } from '../entities/commerce-outbox-event.entity';
import { CommerceOutboxEventPersistenceMapper } from '../mappers/commerce-outbox-event.persistence-mapper';
import { parseCommerceInstant } from '../mappers/commerce-persistence-values';
import { POSTGRES_INTEGER_MAX } from '../mappers/funding-account.persistence-mapper';
import { CommercePersistenceError, CommerceTransactionQuery } from './commerce-transaction-query';

type UpdateResult<Row> = [Row[], number];

interface PostgresClockRow {
  readonly now: Date;
}

interface OutboxFailureUpdatedRow {
  readonly kind: 'UPDATED';
  readonly row: CommerceOutboxEventRow;
}

type OutboxFailureUpdate = OutboxMarkRejection | OutboxFailureUpdatedRow;

/** Manages Commerce outbox rows through the caller's active transaction manager. */
export class TypeOrmCommerceOutboxEventRepository implements CommerceOutboxEventRepositoryPort {
  private readonly sql: CommerceTransactionQuery;
  public constructor(
    manager: EntityManager,
    private readonly mapper: CommerceOutboxEventPersistenceMapper,
  ) {
    this.sql = new CommerceTransactionQuery(manager);
  }

  public async insert(input: RepoInsertOutboxInput): Promise<RepoInsertOutboxResult> {
    const table = `${this.sql.transactionSchema()}.commerce_outbox_events`;
    const event = this.mapper.toRow(input.event);
    const [row] = await this.sql.query<CommerceOutboxEventRow[]>(
      `INSERT INTO ${table} (id, order_id, dedupe_key, payload_version, payload_json, state, owner_token, lease_expires_at, attempt_count, next_attempt_at, delivered_at, permanent_failure_code, last_failure_code, created_at, updated_at, version)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT (dedupe_key) DO NOTHING RETURNING *`,
      [
        event.id,
        event.order_id,
        event.dedupe_key,
        event.payload_version,
        event.payload_json,
        event.state,
        event.owner_token,
        event.lease_expires_at,
        event.attempt_count,
        event.next_attempt_at,
        event.delivered_at,
        event.permanent_failure_code,
        event.last_failure_code,
        event.created_at,
        event.updated_at,
        event.version,
      ],
    );
    return row === undefined
      ? { kind: 'DUPLICATE' }
      : { kind: 'INSERTED', event: this.mapper.toRecord(row) };
  }

  public async claimDue(input: RepoClaimDueOutboxInput): Promise<RepoClaimDueOutboxResult> {
    const rows = await this.claimRows(input, false);
    return { events: rows.map((row) => this.mapper.toRecord(row)) };
  }

  public async claimDueForDispatch(
    input: RepoClaimDueOutboxInput,
  ): Promise<ReadonlyArray<ClaimedOutboxDispatchEvent>> {
    const rows = await this.claimRows(input, true);
    return rows.map((row) => this.mapper.toDispatchClaim(row));
  }

  /** Locks the event until the caller's sink transaction ends. */
  public async lockClaimedForDispatch(input: RepoCheckOutboxLeaseInput): Promise<boolean> {
    const event = await this.lock(input.eventId, false);
    if (event === null) return false;
    const now = await this.databaseNow();
    return (
      classify(
        event,
        input.ownerToken,
        input.expectedVersion,
        parseCommerceInstant(input.at),
        now,
      ) === null
    );
  }

  private async claimRows(
    input: RepoClaimDueOutboxInput,
    requireElapsedLease: boolean,
  ): Promise<ReadonlyArray<CommerceOutboxEventRow>> {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)
      throw new CommercePersistenceError();
    const table = `${this.sql.transactionSchema()}.commerce_outbox_events`;
    const now = parseCommerceInstant(input.now);
    const leaseUntil = parseCommerceInstant(input.leaseUntil);
    if (leaseUntil <= now) throw new CommercePersistenceError();
    const [rows] = await this.sql.query<UpdateResult<CommerceOutboxEventRow>>(
      `WITH due AS (
         SELECT id FROM ${table}
          WHERE (state = 'PENDING' AND next_attempt_at <= $1)
             OR (state = 'LEASED' AND lease_expires_at <= $1
                 AND (NOT $5::boolean OR lease_expires_at <= clock_timestamp()))
          ORDER BY next_attempt_at, id LIMIT $2 FOR UPDATE SKIP LOCKED
       ) UPDATE ${table} event SET state = 'LEASED', owner_token = $3, lease_expires_at = $4,
         updated_at = $1, version = event.version + 1
         FROM due WHERE event.id = due.id RETURNING event.*`,
      [now, input.limit, input.ownerToken, leaseUntil, requireElapsedLease],
    );
    return rows;
  }

  public async markDelivered(input: RepoMarkOutboxDeliveredInput): Promise<RepoMarkOutboxResult> {
    const event = await this.lock(input.eventId);
    if (event === null) return { kind: 'INVALID_STATE' };
    const at = parseCommerceInstant(input.deliveredAt);
    const now = await this.databaseNow();
    const rejection = classify(event, input.ownerToken, input.expectedVersion, at, now);
    if (rejection !== null) return rejection;
    if (event.version >= POSTGRES_INTEGER_MAX) throw new CommercePersistenceError();
    const [rows, affected] = await this.sql.query<UpdateResult<CommerceOutboxEventRow>>(
      `UPDATE ${this.table()} SET state = 'DELIVERED', owner_token = NULL, lease_expires_at = NULL, delivered_at = $2, updated_at = $2, version = version + 1 WHERE id = $1 AND state = 'LEASED' AND owner_token = $3 AND version = $4 AND lease_expires_at > clock_timestamp() RETURNING *`,
      [input.eventId, at, input.ownerToken, input.expectedVersion],
    );
    if (affected === 0 && rows.length === 0) return { kind: 'LEASE_EXPIRED' };
    const updated = rows[0];
    if (affected !== 1 || rows.length !== 1 || updated === undefined)
      throw new CommercePersistenceError();
    return { kind: 'UPDATED', event: this.mapper.toRecord(updated) };
  }

  public async markFailure(input: RepoMarkOutboxFailureInput): Promise<RepoMarkOutboxResult> {
    const result = await this.writeFailure(input, true);
    return result.kind === 'UPDATED'
      ? { kind: 'UPDATED', event: this.mapper.toRecord(result.row) }
      : result;
  }

  /** Persists a fenced failure without decoding the payload that may have caused it. */
  public async markDispatchFailure(input: RepoMarkOutboxFailureInput): Promise<boolean> {
    return (await this.writeFailure(input, false)).kind === 'UPDATED';
  }

  private async writeFailure(
    input: RepoMarkOutboxFailureInput,
    validatePayload: boolean,
  ): Promise<OutboxFailureUpdate> {
    const event = await this.lock(input.eventId, validatePayload);
    if (event === null) return { kind: 'INVALID_STATE' };
    const at = parseCommerceInstant(input.failedAt);
    const next = parseCommerceInstant(input.nextAttemptAt);
    const now = await this.databaseNow();
    const rejection = classify(event, input.ownerToken, input.expectedVersion, at, now);
    if (rejection !== null || next < at) return rejection ?? { kind: 'INVALID_STATE' };
    if (event.version >= POSTGRES_INTEGER_MAX) throw new CommercePersistenceError();
    const attempts = event.attemptCount + 1;
    if (attempts > 3 || event.attemptCount === POSTGRES_INTEGER_MAX)
      throw new CommercePersistenceError();
    const terminal = attempts === 3 || input.terminalFailureCode !== null;
    const [rows, affected] = await this.sql.query<UpdateResult<CommerceOutboxEventRow>>(
      `UPDATE ${this.table()} SET state = $2, owner_token = NULL, lease_expires_at = NULL, attempt_count = $3, next_attempt_at = $4, permanent_failure_code = $5, last_failure_code = $6, updated_at = $7, version = version + 1 WHERE id = $1 AND state = 'LEASED' AND owner_token = $8 AND version = $9 AND lease_expires_at > clock_timestamp() RETURNING *`,
      [
        input.eventId,
        terminal ? 'TERMINAL_FAILED' : 'PENDING',
        attempts,
        next,
        terminal ? input.terminalFailureCode : null,
        input.lastFailureCode,
        at,
        input.ownerToken,
        input.expectedVersion,
      ],
    );
    if (affected === 0 && rows.length === 0) return { kind: 'LEASE_EXPIRED' };
    const updated = rows[0];
    if (affected !== 1 || rows.length !== 1 || updated === undefined)
      throw new CommercePersistenceError();
    return { kind: 'UPDATED', row: updated };
  }

  public async recoverExpiredLeases(
    input: RepoRecoverExpiredOutboxLeasesInput,
  ): Promise<RepoRecoverExpiredOutboxLeasesResult> {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)
      throw new CommercePersistenceError();
    const now = parseCommerceInstant(input.now);
    const table = this.table();
    const [rows] = await this.sql.query<UpdateResult<CommerceOutboxEventRow>>(
      `WITH expired AS (SELECT id FROM ${table} WHERE state = 'LEASED' AND lease_expires_at <= $1 ORDER BY lease_expires_at, id LIMIT $2 FOR UPDATE SKIP LOCKED)
       UPDATE ${table} event SET state = 'PENDING', owner_token = NULL, lease_expires_at = NULL, updated_at = $1, version = event.version + 1 FROM expired WHERE event.id = expired.id RETURNING event.*`,
      [now, input.limit],
    );
    for (const row of rows) this.mapper.toRecord(row);
    return { eventIds: rows.map((row) => row.id) };
  }

  private table(): string {
    return `${this.sql.transactionSchema()}.commerce_outbox_events`;
  }
  private async lock(
    id: string,
    validatePayload = true,
  ): Promise<Nullable<CommerceOutboxEventMetadata>> {
    const [row] = await this.sql.query<CommerceOutboxEventRow[]>(
      `SELECT * FROM ${this.table()} WHERE id = $1 FOR UPDATE`,
      [id],
    );
    if (row === undefined) return null;
    return validatePayload ? this.mapper.toRecord(row) : this.mapper.toMetadata(row);
  }

  private async databaseNow(): Promise<Date> {
    const [clock] = await this.sql.query<PostgresClockRow[]>('SELECT clock_timestamp() AS now', []);
    if (
      clock === undefined ||
      !(clock.now instanceof Date) ||
      !Number.isFinite(clock.now.getTime())
    ) {
      throw new CommercePersistenceError();
    }
    return clock.now;
  }
}

type OutboxMarkRejection =
  | { readonly kind: 'INVALID_STATE' }
  | { readonly kind: 'OWNER_TOKEN_MISMATCH' }
  | { readonly kind: 'LEASE_EXPIRED' }
  | { readonly kind: 'VERSION_MISMATCH' };

function classify(
  event: CommerceOutboxEventMetadata,
  ownerToken: string,
  expectedVersion: number,
  at: Date,
  now: Date,
): Nullable<OutboxMarkRejection> {
  if (event.state !== 'LEASED') return { kind: 'INVALID_STATE' };
  if (event.ownerToken === null || !sameUuid(event.ownerToken, ownerToken))
    return { kind: 'OWNER_TOKEN_MISMATCH' };
  if (
    event.leaseExpiresAt === null ||
    parseCommerceInstant(event.leaseExpiresAt) <= at ||
    parseCommerceInstant(event.leaseExpiresAt) <= now
  )
    return { kind: 'LEASE_EXPIRED' };
  if (parseCommerceInstant(event.updatedAt) > at) return { kind: 'INVALID_STATE' };
  if (event.version !== expectedVersion) return { kind: 'VERSION_MISMATCH' };
  return null;
}

function sameUuid(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}
