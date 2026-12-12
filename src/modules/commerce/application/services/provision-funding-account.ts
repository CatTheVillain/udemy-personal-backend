import type {
  FrozenProvisionProblem,
  FrozenProvisionSuccess,
} from '../../domain/commerce-receipt.types';
import type {
  CommerceTransactionPort,
  CommerceTransactionScope,
} from '../interfaces/commerce-transaction.port';
import {
  type Clock,
  type CommerceProvisionCredentialVerifier,
  type CommerceProvisioningOperatorInput,
  type IdFactory,
  type ProvisionFundingAccountResult,
  type RequiredServerFundingConfiguration,
  type VerifyCommerceProvisionCredentialResult,
} from '../contracts/provision-funding-account.contracts';
import {
  canonicalActorId,
  isCommerceCurrency,
  isProvisionInputValid,
  type ProvisionFingerprintFields,
  provisionRequestFingerprint,
} from '../helpers/provision-funding-account.validation';

export interface ProvisionFundingAccountDependencies {
  readonly transactions: CommerceTransactionPort;
  readonly clock: Clock;
  readonly ids: IdFactory;
  readonly verifier: CommerceProvisionCredentialVerifier;
  readonly configuration: RequiredServerFundingConfiguration;
}

interface ValidatedProvisionCommand extends ProvisionFingerprintFields {
  readonly idempotencyKey: string;
}

/** Creates one trusted actor/currency account and freezes every completed receipt outcome. */
export class ProvisionFundingAccount {
  public constructor(private readonly dependencies: ProvisionFundingAccountDependencies) {}

  public async execute(
    input: CommerceProvisioningOperatorInput,
  ): Promise<ProvisionFundingAccountResult> {
    const { verifier, configuration } = this.dependencies;
    if (!isCommerceCurrency(configuration.currencyCode)) return { kind: 'INVALID_CONFIGURATION' };
    if (
      !isProvisionInputValid(input) ||
      !(input.credentialBuffer instanceof Uint8Array) ||
      input.currencyCode !== configuration.currencyCode
    ) {
      return { kind: 'INVALID_INPUT' };
    }
    const command: ValidatedProvisionCommand = {
      actorId: canonicalActorId(input.actorId),
      currencyCode: input.currencyCode,
      initialMinorUnits: input.initialMinorUnits,
      idempotencyKey: input.idempotencyKey,
    };
    const authorization = await verifyProvisionCredential(verifier, input.credentialBuffer);
    if (authorization.kind !== 'VERIFIED') return { kind: 'UNAUTHORIZED' };

    return this.dependencies.transactions.run({
      execute: async (scope) => {
        const now = this.dependencies.clock.now();
        const admission = await scope.receipts.admit({
          receipt: {
            id: this.dependencies.ids.create(),
            actorId: command.actorId,
            idempotencyKey: command.idempotencyKey,
            operation: 'PROVISION',
            requestFingerprint: provisionRequestFingerprint(command),
            state: 'PENDING',
            frozenPayload: null,
            createdAt: now,
            completedAt: null,
            version: 0,
          },
        });
        if (admission.kind === 'MISMATCH') {
          return { kind: 'IDEMPOTENCY_KEY_CONFLICT', payload: idempotencyConflictPayload() };
        }
        if (admission.kind === 'PENDING_BUSY') {
          return { kind: 'IDEMPOTENCY_KEY_BUSY', payload: idempotencyBusyPayload() };
        }
        if (admission.kind === 'EXACT_REPLAY') {
          const payload = admission.receipt.frozenPayload;
          if (
            payload === null ||
            (payload.kind !== 'PROVISION_SUCCESS' && payload.kind !== 'PROVISION_PROBLEM')
          ) {
            throw new ProvisionFundingAccountPersistenceError();
          }
          return { kind: 'EXACT_REPLAY', payload };
        }

        const payload = await this.createAccount(scope, command, now);
        const completion = await scope.receipts.complete({
          receiptId: admission.receipt.id,
          payload,
          completedAt: now,
          expectedVersion: admission.receipt.version,
        });
        if (completion.kind !== 'COMPLETED') throw new ProvisionFundingAccountPersistenceError();
        return payload.kind === 'PROVISION_SUCCESS'
          ? { kind: 'PROVISIONED', payload }
          : { kind: 'ACCOUNT_ALREADY_EXISTS', payload };
      },
    });
  }

  private async createAccount(
    scope: CommerceTransactionScope,
    command: ValidatedProvisionCommand,
    now: string,
  ): Promise<FrozenProvisionSuccess | FrozenProvisionProblem> {
    const accountId = this.dependencies.ids.create();
    const created = await scope.fundingAccounts.create({
      account: {
        id: accountId,
        actorId: command.actorId,
        currencyCode: command.currencyCode,
        initialMinorUnits: command.initialMinorUnits,
        availableMinorUnits: command.initialMinorUnits,
        heldMinorUnits: 0,
        capturedMinorUnits: 0,
        createdAt: now,
        updatedAt: now,
        version: 0,
      },
    });
    if (created.kind === 'DUPLICATE') return accountAlreadyExistsPayload();
    return {
      kind: 'PROVISION_SUCCESS',
      status: 201,
      code: 'provisioned',
      accountId: created.account.id,
      currencyCode: created.account.currencyCode,
      initialMinorUnits: created.account.initialMinorUnits,
      createdAt: created.account.createdAt,
    };
  }
}

function accountAlreadyExistsPayload(): FrozenProvisionProblem {
  return { kind: 'PROVISION_PROBLEM', status: 409, code: 'account_already_exists' };
}

function idempotencyConflictPayload(): FrozenProvisionProblem {
  return { kind: 'PROVISION_PROBLEM', status: 409, code: 'idempotency_key_conflict' };
}

function idempotencyBusyPayload(): FrozenProvisionProblem {
  return { kind: 'PROVISION_PROBLEM', status: 409, code: 'idempotency_key_busy' };
}

async function verifyProvisionCredential(
  verifier: CommerceProvisionCredentialVerifier,
  credentialBuffer: Uint8Array,
): Promise<VerifyCommerceProvisionCredentialResult> {
  try {
    return await verifier.verify({ purpose: 'commerce-provision', credentialBuffer });
  } catch {
    throw new ProvisionFundingAccountAuthorizationError();
  }
}

class ProvisionFundingAccountPersistenceError extends Error {
  public constructor() {
    super('Commerce funding account provision persistence failed.');
    this.name = 'ProvisionFundingAccountPersistenceError';
  }
}

class ProvisionFundingAccountAuthorizationError extends Error {
  public constructor() {
    super('Commerce funding account provision authorization failed.');
    this.name = 'ProvisionFundingAccountAuthorizationError';
  }
}
