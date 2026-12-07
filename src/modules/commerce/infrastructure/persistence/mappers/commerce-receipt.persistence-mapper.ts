import { isUuid } from '#shared/validation/uuid.validation';
import type {
  CommerceOperation,
  CommerceReceipt,
  FrozenReceiptPayload,
  UtcInstant,
} from '../../../domain/commerce-receipt.types';
import { CommerceReceiptCodec, isUtcInstant } from '../codec/receipt.codec';
import type { CommerceReceiptRow } from '../entities/commerce-receipt.entity';

/** An invalid stored or submitted receipt cannot become a replayable outcome. */
export class CommerceReceiptInvariantError extends Error {
  public constructor() {
    super('Commerce receipt invariant is corrupt.');
    this.name = 'CommerceReceiptInvariantError';
  }
}

/** Owns literal row conversion and rejects inconsistent receipt state at the persistence boundary. */
export class CommerceReceiptPersistenceMapper {
  private readonly codec = new CommerceReceiptCodec();

  public toRecord(row: CommerceReceiptRow): CommerceReceipt {
    validateRow(row);
    let frozenPayload = null;
    if (row.frozen_payload_json !== null) {
      const decoded = this.codec.decode({ serialized: row.frozen_payload_json });
      if (decoded.kind !== 'DECODED' || !matchesOperation(row.operation, decoded.payload)) {
        throw new CommerceReceiptInvariantError();
      }
      frozenPayload = decoded.payload;
    }
    return {
      id: row.id,
      actorId: row.actor_id,
      idempotencyKey: row.idempotency_key,
      operation: row.operation,
      requestFingerprint: row.request_fingerprint,
      state: row.state,
      frozenPayload,
      createdAt: row.created_at.toISOString(),
      completedAt: row.completed_at === null ? null : row.completed_at.toISOString(),
      version: row.version,
    };
  }

  public toRow(record: CommerceReceipt): CommerceReceiptRow {
    const row: CommerceReceiptRow = {
      id: record.id,
      actor_id: record.actorId,
      idempotency_key: record.idempotencyKey,
      operation: record.operation,
      request_fingerprint: record.requestFingerprint,
      state: record.state,
      frozen_payload_json:
        record.frozenPayload === null ? null : this.encode(record.operation, record.frozenPayload),
      created_at: toDate(record.createdAt),
      completed_at: record.completedAt === null ? null : toDate(record.completedAt),
      version: record.version,
    };
    validateRow(row);
    return row;
  }

  private encode(operation: CommerceOperation, payload: FrozenReceiptPayload): string {
    if (!matchesOperation(operation, payload)) throw new CommerceReceiptInvariantError();
    try {
      return this.codec.encode({ payload }).serialized;
    } catch {
      throw new CommerceReceiptInvariantError();
    }
  }
}

function validateRow(row: CommerceReceiptRow): void {
  if (
    !isUuid(row.id) ||
    !isUuid(row.actor_id) ||
    typeof row.idempotency_key !== 'string' ||
    !/^[\x20-\x7e]{1,128}$/.test(row.idempotency_key) ||
    typeof row.request_fingerprint !== 'string' ||
    row.request_fingerprint.trim().length === 0 ||
    (row.operation !== 'PROVISION' &&
      row.operation !== 'RESERVE' &&
      row.operation !== 'CAPTURE' &&
      row.operation !== 'RELEASE') ||
    !Number.isInteger(row.version) ||
    row.version < 0 ||
    row.version > 2147483647 ||
    !isDate(row.created_at)
  ) {
    throw new CommerceReceiptInvariantError();
  }

  const pending =
    row.state === 'PENDING' && row.frozen_payload_json === null && row.completed_at === null;
  const completed =
    row.state === 'COMPLETED' &&
    typeof row.frozen_payload_json === 'string' &&
    isDate(row.completed_at);
  if (!pending && !completed) throw new CommerceReceiptInvariantError();
}

function isDate(value: unknown): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

function toDate(value: UtcInstant): Date {
  if (!isUtcInstant(value)) throw new CommerceReceiptInvariantError();
  return new Date(value);
}

function matchesOperation(operation: CommerceOperation, payload: FrozenReceiptPayload): boolean {
  return typeof payload?.kind === 'string' && payload.kind.startsWith(`${operation}_`);
}
