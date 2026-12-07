import type { Nullable } from '#shared/types/absence.types';
import type { CurrencyCode, UtcInstant } from '../../../domain/commerce-receipt.types';
import type { SettlementState } from '../../../domain/settlement-attempt.types';
import { isUtcInstant } from '../codec/receipt.codec';

/** Raised when a value contradicts the persisted Commerce contract. */
export class CommercePersistenceInvariantError extends Error {
  public constructor() {
    super('Commerce persistence invariant failed.');
    this.name = 'CommercePersistenceInvariantError';
  }
}

export function isCommerceCurrency(value: unknown): value is CurrencyCode {
  return typeof value === 'string' && /^[A-Z]{3}$/.test(value);
}

export function isCommerceSettlementState(value: unknown): value is SettlementState {
  return (
    value === 'RESERVED' || value === 'CAPTURED' || value === 'RELEASED' || value === 'EXPIRED'
  );
}

export function parseCommerceInstant(value: UtcInstant): Date {
  if (!isUtcInstant(value)) throw new CommercePersistenceInvariantError();
  return new Date(value);
}

export function formatCommerceInstant(value: Date): UtcInstant {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new CommercePersistenceInvariantError();
  }
  return value.toISOString();
}

export function parseNullableCommerceInstant(value: Nullable<UtcInstant>): Nullable<Date> {
  return value === null ? null : parseCommerceInstant(value);
}

export function formatNullableCommerceInstant(value: Nullable<Date>): Nullable<UtcInstant> {
  return value === null ? null : formatCommerceInstant(value);
}
