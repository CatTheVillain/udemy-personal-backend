import type { Nullable } from '#shared/types/absence.types';
import type { UtcInstant } from '../../domain/commerce-receipt.types';
import type {
  RepoMarkOutboxFailureInput,
  RepoOutboxLeaseIdentity,
} from '../contracts/commerce-outbox-event.contracts';
import type { SyntheticNotificationSinkOutcome } from '../contracts/dispatch-commerce-outbox.contracts';

export const OUTBOX_LEASE_MILLISECONDS = 30_000;
const OUTBOX_MAX_FAILURES = 3;

export type DispatchFailureCode =
  | 'OUTBOX_PAYLOAD_INVALID'
  | 'SYNTHETIC_DELIVERY_DIGEST_MISMATCH'
  | 'SYNTHETIC_FAILURE'
  | 'SYNTHETIC_PERMANENT';

export interface DispatchFailurePlan {
  readonly terminal: boolean;
  readonly mark: RepoMarkOutboxFailureInput;
}

export function addOutboxMilliseconds(now: UtcInstant, milliseconds: number): UtcInstant {
  return new Date(Date.parse(now) + milliseconds).toISOString();
}

export function planDispatchFailure(
  identity: RepoOutboxLeaseIdentity,
  code: DispatchFailureCode,
  attemptCount: number,
  now: UtcInstant,
): DispatchFailurePlan {
  const permanent = code !== 'SYNTHETIC_FAILURE';
  const terminal = permanent || attemptCount + 1 >= OUTBOX_MAX_FAILURES;
  const delay = attemptCount === 0 ? 1_000 : 10_000;
  return {
    terminal,
    mark: {
      ...identity,
      failedAt: now,
      nextAttemptAt: terminal ? now : addOutboxMilliseconds(now, delay),
      terminalFailureCode: permanent ? code : null,
      lastFailureCode: code,
    },
  };
}

export function classifySyntheticFailure(
  kind: SyntheticNotificationSinkOutcome,
): Nullable<DispatchFailureCode> {
  switch (kind) {
    case 'DELIVERED':
      return null;
    case 'TRANSIENT_FAILURE':
      return 'SYNTHETIC_FAILURE';
    case 'PERMANENT_FAILURE':
      return 'SYNTHETIC_PERMANENT';
    default:
      throw new Error('Synthetic notification outcome is invalid.');
  }
}
