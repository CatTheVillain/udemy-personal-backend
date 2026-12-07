import { isUuid } from '#shared/validation/uuid.validation';
import type { UtcInstant } from '../../../domain/commerce-receipt.types';
import type { FundingAccount } from '../../../domain/funding-account.types';
import { isUtcInstant } from '../codec/receipt.codec';
import type { FundingAccountRow } from '../entities/funding-account.entity';

export const POSTGRES_INTEGER_MAX = 2147483647;

export class FundingAccountInvariantError extends Error {
  public constructor() {
    super('Commerce funding account invariant is corrupt.');
    this.name = 'FundingAccountInvariantError';
  }
}

/** Maps literal ledger rows and rejects corrupt persisted accounts. */
export class FundingAccountPersistenceMapper {
  public toRow(record: FundingAccount): FundingAccountRow {
    const row: FundingAccountRow = {
      id: record.id,
      actor_id: record.actorId,
      currency_code: record.currencyCode,
      initial_minor_units: record.initialMinorUnits,
      available_minor_units: record.availableMinorUnits,
      held_minor_units: record.heldMinorUnits,
      captured_minor_units: record.capturedMinorUnits,
      created_at: toDate(record.createdAt),
      updated_at: toDate(record.updatedAt),
      version: record.version,
    };
    validateRow(row);
    return row;
  }

  public toRecord(row: FundingAccountRow): FundingAccount {
    validateRow(row);
    return {
      id: row.id,
      actorId: row.actor_id,
      currencyCode: row.currency_code,
      initialMinorUnits: row.initial_minor_units,
      availableMinorUnits: row.available_minor_units,
      heldMinorUnits: row.held_minor_units,
      capturedMinorUnits: row.captured_minor_units,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      version: row.version,
    };
  }
}

export function isNonnegativePostgresInteger(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= POSTGRES_INTEGER_MAX;
}

function validateRow(row: FundingAccountRow): void {
  const amounts = [
    row.initial_minor_units,
    row.available_minor_units,
    row.held_minor_units,
    row.captured_minor_units,
  ];
  if (
    !isUuid(row.id) ||
    !isUuid(row.actor_id) ||
    typeof row.currency_code !== 'string' ||
    !/^[A-Z]{3}$/.test(row.currency_code) ||
    !amounts.every(isNonnegativePostgresInteger) ||
    !isNonnegativePostgresInteger(row.version) ||
    !isDate(row.created_at) ||
    !isDate(row.updated_at)
  ) {
    throw new FundingAccountInvariantError();
  }

  // The sum of three bounded int32 values is exact in a JavaScript number.
  if (
    row.initial_minor_units !==
    row.available_minor_units + row.held_minor_units + row.captured_minor_units
  ) {
    throw new FundingAccountInvariantError();
  }
}

function isDate(value: unknown): value is Date {
  return (
    value instanceof Date && Number.isFinite(value.getTime()) && isUtcInstant(value.toISOString())
  );
}

function toDate(value: UtcInstant): Date {
  if (!isUtcInstant(value)) throw new FundingAccountInvariantError();
  return new Date(value);
}
