import type { AttemptReservationExpiryCandidate } from '../contracts/attempt-reservation.contracts';
import type {
  ReconcileExpiredReservationsDependencies,
  ReconcileExpiredReservationsInput,
  ReconcileExpiredReservationsPageInput,
  ReconcileExpiredReservationsPageResult,
  ReconcileExpiredReservationsResult,
} from '../contracts/reconcile-expired-reservations.contracts';
import { lockTerminalOrder } from './lock-terminal-order';
import { transitionTerminalOrder } from './transition-terminal-order';

/** Reevaluates each due candidate inside its own origin-receipt-fenced transaction. */
export class ReconcileExpiredReservationsUseCase {
  public constructor(private readonly dependencies: ReconcileExpiredReservationsDependencies) {}

  public async execute(
    input: ReconcileExpiredReservationsInput,
  ): Promise<ReconcileExpiredReservationsResult> {
    const { result } = await this.reconcilePage(input);
    return result;
  }

  public async reconcilePage(
    input: ReconcileExpiredReservationsPageInput,
  ): Promise<ReconcileExpiredReservationsPageResult> {
    const candidates = await this.dependencies.transactions.run({
      expiry: true,
      execute: ({ attemptReservations }) =>
        attemptReservations.selectExpiryCandidates({
          limit: input.limit,
          selectionBefore: input.selectionNow,
          includeOrderItemIds: true,
          ...(input.after === undefined ? {} : { after: input.after }),
        }),
    });

    let expired = 0;
    let skippedNotEligible = 0;
    let failures = 0;
    for (const candidate of candidates) {
      try {
        const transitioned = await this.expireCandidate(candidate);
        if (transitioned) expired += 1;
        else skippedNotEligible += 1;
      } catch {
        failures += 1;
      }
    }
    const last = candidates.at(-1);
    const next =
      last !== undefined && candidates.length === input.limit
        ? { expiresAt: last.expiresAt, reservationId: last.reservationId }
        : null;
    return { result: { examined: candidates.length, expired, skippedNotEligible, failures }, next };
  }

  private expireCandidate(candidate: AttemptReservationExpiryCandidate): Promise<boolean> {
    return this.dependencies.transactions.run({
      expiry: true,
      execute: async (scope) => {
        const locked = await lockTerminalOrder(scope, {
          actorId: candidate.actorId,
          orderId: candidate.orderId,
          accountId: candidate.accountId,
          originReceiptId: candidate.originReceiptId,
          reservationId: candidate.reservationId,
          attemptId: candidate.attemptId,
          immutableOrderItems: candidate.orderItems,
          ...(candidate.orderItemIds === undefined ? {} : { orderItemIds: candidate.orderItemIds }),
        });
        const now = this.dependencies.clock.now();
        if (
          locked.reservation.state !== 'RESERVED' ||
          Date.parse(now) < Date.parse(locked.attempt.expiresAt)
        ) {
          return false;
        }
        await transitionTerminalOrder(scope, locked, 'EXPIRED', now);
        return true;
      },
    });
  }
}
