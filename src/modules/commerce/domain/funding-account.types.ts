import type {
  CurrencyCode,
  EntityVersion,
  MinorUnit,
  UtcInstant,
  Uuid,
} from './commerce-receipt.types';

/** The four conserved money buckets of one actor's funding account in one currency. */
export interface FundingAccount {
  readonly id: Uuid;
  readonly actorId: Uuid;
  readonly currencyCode: CurrencyCode;
  readonly initialMinorUnits: MinorUnit;
  readonly availableMinorUnits: MinorUnit;
  readonly heldMinorUnits: MinorUnit;
  readonly capturedMinorUnits: MinorUnit;
  readonly createdAt: UtcInstant;
  readonly updatedAt: UtcInstant;
  readonly version: EntityVersion;
}
