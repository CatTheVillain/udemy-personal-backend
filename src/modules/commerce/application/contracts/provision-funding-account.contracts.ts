import type {
  CurrencyCode,
  FrozenProvisionProblem,
  FrozenProvisionSuccess,
  IdempotencyKey,
  MinorUnit,
  UtcInstant,
  Uuid,
} from '../../domain/commerce-receipt.types';

export interface Clock {
  now(): UtcInstant;
}

export interface IdFactory {
  create(): Uuid;
}

/** Verifies only a server-to-server provision request before it enters Commerce. */
export interface CommerceProvisionCredentialVerifier {
  verify(
    input: VerifyCommerceProvisionCredentialInput,
  ): Promise<VerifyCommerceProvisionCredentialResult>;
}

export interface VerifyCommerceProvisionCredentialInput {
  readonly purpose: 'commerce-provision';
  readonly credentialBuffer: Uint8Array;
}

export type VerifyCommerceProvisionCredentialResult =
  { readonly kind: 'VERIFIED' } | { readonly kind: 'REJECTED' };

/** Supplies the one selected server currency. It has no automatic funding behavior. */
export interface RequiredServerFundingConfiguration {
  readonly currencyCode: CurrencyCode;
}

/** Trusted operator data. This is not a transport DTO or a public account API. */
export interface CommerceProvisioningOperatorInput {
  readonly actorId: Uuid;
  readonly currencyCode: CurrencyCode;
  readonly initialMinorUnits: MinorUnit;
  readonly idempotencyKey: IdempotencyKey;
  readonly credentialBuffer: Uint8Array;
}

export type ProvisionFundingAccountResult =
  | { readonly kind: 'PROVISIONED'; readonly payload: FrozenProvisionSuccess }
  | {
      readonly kind: 'EXACT_REPLAY';
      readonly payload: FrozenProvisionSuccess | FrozenProvisionProblem;
    }
  | { readonly kind: 'ACCOUNT_ALREADY_EXISTS'; readonly payload: FrozenProvisionProblem }
  | { readonly kind: 'IDEMPOTENCY_KEY_CONFLICT'; readonly payload: FrozenProvisionProblem }
  | { readonly kind: 'IDEMPOTENCY_KEY_BUSY'; readonly payload: FrozenProvisionProblem }
  | { readonly kind: 'UNAUTHORIZED' }
  | { readonly kind: 'INVALID_INPUT' }
  | { readonly kind: 'INVALID_CONFIGURATION' };
