import { createHash } from 'node:crypto';

import { isUuid } from '#shared/validation/uuid.validation';

import type {
  CurrencyCode,
  IdempotencyKey,
  MinorUnit,
  Uuid,
} from '../../domain/commerce-receipt.types';

const POSTGRES_INTEGER_MAX = 2147483647;

export interface ProvisionInputFields {
  actorId: Uuid;
  currencyCode: CurrencyCode;
  initialMinorUnits: MinorUnit;
  idempotencyKey: IdempotencyKey;
}

export interface ProvisionFingerprintFields {
  actorId: Uuid;
  currencyCode: CurrencyCode;
  initialMinorUnits: MinorUnit;
}

export function isProvisionInputValid(input: ProvisionInputFields): boolean {
  return (
    isUuid(input.actorId) &&
    isCommerceCurrency(input.currencyCode) &&
    Number.isInteger(input.initialMinorUnits) &&
    input.initialMinorUnits >= 0 &&
    input.initialMinorUnits <= POSTGRES_INTEGER_MAX &&
    typeof input.idempotencyKey === 'string' &&
    /^[\x20-\x7e]{1,128}$/.test(input.idempotencyKey)
  );
}

export function isCommerceCurrency(value: unknown): value is CurrencyCode {
  return typeof value === 'string' && /^[A-Z]{3}$/.test(value);
}

export function canonicalActorId(actorId: Uuid): Uuid {
  return actorId.toLowerCase();
}

export function provisionRequestFingerprint(input: ProvisionFingerprintFields): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        operation: 'PROVISION',
        actorId: input.actorId,
        currencyCode: input.currencyCode,
        initialMinorUnits: input.initialMinorUnits,
      }),
    )
    .digest('hex');
}
