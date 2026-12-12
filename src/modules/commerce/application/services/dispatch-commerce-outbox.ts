import type { Nullable } from '#shared/types/absence.types';
import type { CommerceOutboxPayload } from '../../domain/commerce-outbox-event.types';
import type { UtcInstant } from '../../domain/commerce-receipt.types';
import type {
  ClaimedOutboxDispatchEvent,
  RepoOutboxLeaseIdentity,
} from '../contracts/commerce-outbox-event.contracts';
import type {
  DispatchCommerceOutboxInput,
  DispatchCommerceOutboxResult,
  SyntheticNotificationSink,
  SyntheticNotificationSinkResult,
} from '../contracts/dispatch-commerce-outbox.contracts';
import type { IdFactory } from '../contracts/provision-funding-account.contracts';
import {
  addOutboxMilliseconds,
  classifySyntheticFailure,
  type DispatchFailureCode,
  OUTBOX_LEASE_MILLISECONDS,
  planDispatchFailure,
} from '../helpers/dispatch-commerce-outbox.policy';
import { digestSyntheticNotification } from '../helpers/synthetic-notification-payload-digest';
import type {
  CommerceOutboxDispatchTransactionPort,
  SyntheticNotificationDispatchRepositoryPort,
} from '../interfaces/commerce-outbox-dispatch-transaction.port';

export interface DispatchCommerceOutboxDependencies {
  readonly transactions: CommerceOutboxDispatchTransactionPort;
  readonly sink: SyntheticNotificationSink;
  readonly ids: IdFactory;
}

type DispatchOutcome = 'DELIVERED' | 'RETRY_SCHEDULED' | 'TERMINAL_FAILURE' | 'LEASE_LOST';
type SyntheticAttemptOutcome = 'DELIVERED' | 'LEASE_LOST' | DispatchFailureCode;
type PriorDeliveryOutcome = 'DELIVERED' | 'SYNTHETIC_DELIVERY_DIGEST_MISMATCH';

/** Dispatches one bounded batch of committed Commerce events to the persisted synthetic sink. */
export class DispatchCommerceOutboxUseCase {
  public constructor(private readonly dependencies: DispatchCommerceOutboxDependencies) {}

  public async execute(input: DispatchCommerceOutboxInput): Promise<DispatchCommerceOutboxResult> {
    const ownerToken = this.dependencies.ids.create();
    const leaseUntil = addOutboxMilliseconds(input.now, OUTBOX_LEASE_MILLISECONDS);
    const claimed = await this.dependencies.transactions.run({
      execute: (scope) => scope.outbox.claimDueForDispatch({ ...input, ownerToken, leaseUntil }),
    });

    let deliveredCount = 0;
    let retryScheduledCount = 0;
    let terminalFailureCount = 0;
    let batchFailed = false;
    for (const event of claimed) {
      try {
        const outcome = await this.dispatch(
          event,
          { eventId: event.id, expectedVersion: event.version, ownerToken },
          input.now,
        );
        if (outcome === 'DELIVERED') deliveredCount += 1;
        if (outcome === 'RETRY_SCHEDULED') retryScheduledCount += 1;
        if (outcome === 'TERMINAL_FAILURE') terminalFailureCount += 1;
      } catch {
        // Leave an interrupted claim recoverable, while dispatching the rest of this batch.
        batchFailed = true;
      }
    }
    if (batchFailed) throw new Error('Commerce outbox dispatch did not complete.');

    return {
      claimedCount: claimed.length,
      deliveredCount,
      retryScheduledCount,
      terminalFailureCount,
    };
  }

  private async dispatch(
    event: ClaimedOutboxDispatchEvent,
    identity: RepoOutboxLeaseIdentity,
    now: UtcInstant,
  ): Promise<DispatchOutcome> {
    const outcome =
      event.payload === null
        ? 'OUTBOX_PAYLOAD_INVALID'
        : await this.attemptDelivery(event.payload, identity, now);
    if (outcome === 'LEASE_LOST') return outcome;
    if (outcome === 'DELIVERED') {
      // Ack in a new transaction. A restart can recover the already committed sink receipt.
      const marked = await this.dependencies.transactions.run({
        execute: (scope) => scope.outbox.markDelivered({ ...identity, deliveredAt: now }),
      });
      return marked.kind === 'UPDATED' ? 'DELIVERED' : 'LEASE_LOST';
    }

    return this.dependencies.transactions.run({
      execute: async ({ outbox, deliveries }) => {
        let failure = outcome;
        if (event.payload !== null) {
          if (!(await outbox.lockClaimedForDispatch({ ...identity, at: now }))) return 'LEASE_LOST';
          // A fresh transaction must resolve any prior delivery before spending another attempt.
          const prior = await lookupDelivery(deliveries, identity, event.payload);
          if (prior === 'DELIVERED') {
            const marked = await outbox.markDelivered({ ...identity, deliveredAt: now });
            return marked.kind === 'UPDATED' ? 'DELIVERED' : 'LEASE_LOST';
          }
          failure = prior ?? failure;
        }
        const retry = planDispatchFailure(identity, failure, event.attemptCount, now);
        if (!(await outbox.markDispatchFailure(retry.mark))) return 'LEASE_LOST';
        return retry.terminal ? 'TERMINAL_FAILURE' : 'RETRY_SCHEDULED';
      },
    });
  }

  private async attemptDelivery(
    payload: CommerceOutboxPayload,
    identity: RepoOutboxLeaseIdentity,
    now: UtcInstant,
  ): Promise<SyntheticAttemptOutcome> {
    const fence = { ...identity, at: now };
    try {
      return await this.dependencies.transactions.run<SyntheticAttemptOutcome>({
        execute: async ({ outbox, deliveries }) => {
          if (!(await outbox.lockClaimedForDispatch(fence))) return 'LEASE_LOST';

          const prior = await lookupDelivery(deliveries, identity, payload);
          if (prior !== null) return prior;

          let result: SyntheticNotificationSinkResult;
          try {
            result = await this.dependencies.sink.deliver(
              { eventId: identity.eventId, payload, deliveredAt: now },
              deliveries,
            );
          } catch {
            // Only failure of the sink attempt itself may consume a retry after rollback.
            throw new SyntheticDispatchRollback('SYNTHETIC_FAILURE');
          }
          const code = classifySyntheticFailure(result.kind);
          if (code !== null) throw new SyntheticDispatchRollback(code);
          if ((await lookupDelivery(deliveries, identity, payload)) !== 'DELIVERED') {
            throw new SyntheticDispatchRollback('SYNTHETIC_FAILURE');
          }
          if (!(await outbox.lockClaimedForDispatch(fence)))
            throw new SyntheticDispatchRollback(null);
          return 'DELIVERED';
        },
      });
    } catch (error: unknown) {
      if (error instanceof SyntheticDispatchRollback) return error.failureCode ?? 'LEASE_LOST';
      throw error;
    }
  }
}

async function lookupDelivery(
  deliveries: SyntheticNotificationDispatchRepositoryPort,
  identity: RepoOutboxLeaseIdentity,
  payload: CommerceOutboxPayload,
): Promise<Nullable<PriorDeliveryOutcome>> {
  const prior = await deliveries.findByEventId(identity.eventId);
  if (prior === null) return null;
  return prior.outboxEventId === identity.eventId &&
    prior.payloadDigest === digestSyntheticNotification(payload)
    ? 'DELIVERED'
    : 'SYNTHETIC_DELIVERY_DIGEST_MISMATCH';
}

class SyntheticDispatchRollback extends Error {
  public constructor(public readonly failureCode: Nullable<DispatchFailureCode>) {
    super('Synthetic notification transaction was rolled back.');
  }
}
