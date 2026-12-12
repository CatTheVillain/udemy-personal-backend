import type { EntityManager } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import type {
  CommerceReceiptRepositoryPort,
  PendingReserveReceiptIdentity,
  RepoAdmitReceiptInput,
  RepoAdmitReceiptResult,
  RepoCompleteReceiptInput,
  RepoCompleteReceiptResult,
  RepoFindReceiptInput,
  RepoAdmitTimedReceiptInput,
  TerminalReceiptOperation,
} from '../../../application/interfaces/commerce-receipt.repository.port';
import type { CommerceReceipt, Uuid } from '../../../domain/commerce-receipt.types';
import type { CommerceReceiptRow } from '../entities/commerce-receipt.entity';
import {
  CommerceReceiptInvariantError,
  CommerceReceiptPersistenceMapper,
} from '../mappers/commerce-receipt.persistence-mapper';

/** A persistence failure safe to propagate to the owner of the transaction. */
export class CommerceReceiptPersistenceError extends Error {
  public constructor(message = 'Commerce receipt persistence failed.') {
    super(message);
    this.name = 'CommerceReceiptPersistenceError';
  }
}

/** Manages receipt rows in an existing caller-owned PostgreSQL READ COMMITTED transaction. */
export class TypeOrmCommerceReceiptRepository implements CommerceReceiptRepositoryPort {
  public constructor(
    private readonly manager: EntityManager,
    private readonly mapper: CommerceReceiptPersistenceMapper = new CommerceReceiptPersistenceMapper(),
  ) {}

  public async admit(input: RepoAdmitReceiptInput): Promise<RepoAdmitReceiptResult> {
    const table = this.transactionTable();
    const row = this.toAdmissionRow(input);
    const [inserted] = await this.query<CommerceReceiptRow[]>(
      `INSERT INTO ${table}
        (id, actor_id, idempotency_key, operation, request_fingerprint, state,
         frozen_payload_json, created_at, completed_at, version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8::timestamptz, statement_timestamp()), $9, $10)
       ON CONFLICT (actor_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [
        row.id,
        row.actor_id,
        row.idempotency_key,
        row.operation,
        row.request_fingerprint,
        row.state,
        row.frozen_payload_json,
        row.created_at,
        row.completed_at,
        row.version,
      ],
    );
    if (inserted !== undefined)
      return { kind: 'INSERTED', receipt: this.mapper.toRecord(inserted) };

    // Under READ COMMITTED this separate statement sees the winner that committed past the conflict.
    const [locked] = await this.query<CommerceReceiptRow[]>(
      `SELECT * FROM ${table} WHERE actor_id = $1 AND idempotency_key = $2 FOR UPDATE`,
      [row.actor_id, row.idempotency_key],
    );
    if (
      locked === undefined ||
      locked.actor_id !== row.actor_id.toLowerCase() ||
      locked.idempotency_key !== row.idempotency_key
    ) {
      throw new CommerceReceiptInvariantError();
    }
    if (
      locked.operation !== row.operation ||
      locked.request_fingerprint !== row.request_fingerprint
    ) {
      return { kind: 'MISMATCH' };
    }
    const receipt = this.mapper.toRecord(locked);
    return receipt.state === 'COMPLETED'
      ? { kind: 'EXACT_REPLAY', receipt }
      : { kind: 'PENDING_BUSY' };
  }

  public async complete(input: RepoCompleteReceiptInput): Promise<RepoCompleteReceiptResult> {
    const table = this.transactionTable();
    try {
      const receipt = await this.lockById(table, input.receiptId);
      if (receipt === null) return { kind: 'MISSING' };
      if (receipt.state !== 'PENDING' || receipt.version !== input.expectedVersion) {
        return { kind: 'VERSION_MISMATCH' };
      }
      const row = this.mapper.toRow({
        ...receipt,
        state: 'COMPLETED',
        frozenPayload: input.payload,
        completedAt: input.completedAt ?? receipt.createdAt,
        version: receipt.version + 1,
      });
      const [rows] = await this.query<ReceiptUpdateResult>(
        `UPDATE ${table}
         SET state = 'COMPLETED', frozen_payload_json = $2,
             completed_at = COALESCE($3::timestamptz, statement_timestamp()), version = $4
         WHERE id = $1 AND state = 'PENDING' AND version = $5
         RETURNING *`,
        [
          row.id,
          row.frozen_payload_json,
          input.completedAt === undefined ? null : row.completed_at,
          row.version,
          input.expectedVersion,
        ],
      );
      const completed = rows[0];
      if (completed === undefined) return { kind: 'VERSION_MISMATCH' };
      return { kind: 'COMPLETED', receipt: this.mapper.toRecord(completed) };
    } catch (error: unknown) {
      if (error instanceof CommerceReceiptInvariantError) return { kind: 'INVARIANT_CORRUPT' };
      throw error;
    }
  }

  public async findLocked(input: RepoFindReceiptInput): Promise<Nullable<CommerceReceipt>> {
    return this.lockById(this.transactionTable(), input.receiptId);
  }

  private toAdmissionRow(input: RepoAdmitReceiptInput): ReceiptAdmissionRow {
    if ('reserve' in input) return untimedRow(input.reserve, 'RESERVE');
    if ('terminal' in input) return untimedRow(input.terminal, input.terminal.operation);
    return this.toTimedPendingRow(input);
  }

  private toTimedPendingRow({ receipt }: RepoAdmitTimedReceiptInput): CommerceReceiptRow {
    if (receipt.state !== 'PENDING') throw new CommerceReceiptInvariantError();
    return this.mapper.toRow(receipt);
  }

  private async lockById(table: string, id: Uuid): Promise<Nullable<CommerceReceipt>> {
    const [row] = await this.query<CommerceReceiptRow[]>(
      `SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`,
      [id],
    );
    return row === undefined ? null : this.mapper.toRecord(row);
  }

  private transactionTable(): string {
    const runner = this.manager.queryRunner;
    if (runner === undefined || runner.isReleased || !runner.isTransactionActive) {
      throw new CommerceReceiptPersistenceError(
        'Commerce receipt persistence requires an active transaction manager.',
      );
    }

    const options = this.manager.connection.options;
    if (options.type !== 'postgres' || options.schema === undefined) {
      throw new CommerceReceiptPersistenceError(
        'Commerce receipt persistence requires a PostgreSQL schema.',
      );
    }
    return `"${options.schema.replaceAll('"', '""')}"."commerce_receipts"`;
  }

  private async query<T>(sql: string, parameters: unknown[]): Promise<T> {
    try {
      return await this.manager.query<T>(sql, parameters);
    } catch {
      // The actor/key conflict is handled by INSERT itself. Other failures abort the caller's work.
      throw new CommerceReceiptPersistenceError();
    }
  }
}

interface ReceiptAdmissionRow extends Omit<CommerceReceiptRow, 'created_at'> {
  readonly created_at: Nullable<Date>;
}

type UntimedReceiptOperation = 'RESERVE' | TerminalReceiptOperation;

function untimedRow(
  identity: PendingReserveReceiptIdentity,
  operation: UntimedReceiptOperation,
): ReceiptAdmissionRow {
  return {
    id: identity.id,
    actor_id: identity.actorId,
    idempotency_key: identity.idempotencyKey,
    operation,
    request_fingerprint: identity.requestFingerprint,
    state: 'PENDING',
    frozen_payload_json: null,
    created_at: null,
    completed_at: null,
    version: 0,
  };
}

/** TypeORM's PostgreSQL raw UPDATE result is [returned rows, affected rows]. */
type ReceiptUpdateResult = [CommerceReceiptRow[], number];
