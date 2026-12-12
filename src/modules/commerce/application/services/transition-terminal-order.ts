import type { AttemptReservation } from '../../domain/attempt-reservation.types';
import type { UtcInstant } from '../../domain/commerce-receipt.types';
import {
  CommerceTerminalInvariantError,
  type LockedTerminalOrder,
} from '../contracts/order-terminal.contracts';
import type { CommerceTransactionScope } from '../interfaces/commerce-transaction.port';

type TerminalSettlementState = 'CAPTURED' | 'RELEASED' | 'EXPIRED';

/** Moves the exact reservation amount before atomically changing all three RESERVED rows. */
export async function transitionTerminalOrder(
  scope: CommerceTransactionScope,
  locked: LockedTerminalOrder,
  toState: TerminalSettlementState,
  at: UtcInstant,
): Promise<AttemptReservation> {
  const { account, attempt, order, reservation } = locked;
  const movement = {
    accountId: account.id,
    reservationId: reservation.id,
    amount: reservation.heldMinorUnits,
    expectedVersion: account.version,
  };
  const funds = await (toState === 'CAPTURED'
    ? scope.fundingAccounts.moveHeldToCaptured(movement)
    : scope.fundingAccounts.moveHeldToAvailable(movement));
  if (funds.kind !== 'MOVED') throw new CommerceTerminalInvariantError();

  const transition = { fromState: 'RESERVED', toState, at } as const;
  const changedReservation = await scope.attemptReservations.transition({
    ...transition,
    reservationId: reservation.id,
    expectedVersion: reservation.version,
  });
  if (changedReservation.kind !== 'TRANSITIONED') throw new CommerceTerminalInvariantError();
  const changedAttempt = await scope.settlementAttempts.transition({
    ...transition,
    attemptId: attempt.id,
    expectedVersion: attempt.version,
  });
  if (changedAttempt.kind !== 'TRANSITIONED') throw new CommerceTerminalInvariantError();
  const changedOrder = await scope.orders.transition({
    ...transition,
    orderId: order.id,
    expectedVersion: order.version,
  });
  if (changedOrder.kind !== 'TRANSITIONED') throw new CommerceTerminalInvariantError();
  return changedReservation.reservation;
}
