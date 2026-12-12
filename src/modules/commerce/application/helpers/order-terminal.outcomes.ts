import type {
  CommerceReceipt,
  FrozenTerminalProblem,
  FrozenTerminalSuccess,
  FrozenTerminalProblemCode,
} from '../../domain/commerce-receipt.types';
import type { AttemptReservation } from '../../domain/attempt-reservation.types';
import {
  CommerceTerminalInvariantError,
  type FrozenTerminalOutcome,
  type LockedTerminalOrder,
  type OrderTerminalResult,
} from '../contracts/order-terminal.contracts';
import type { TerminalReceiptOperation } from '../interfaces/commerce-receipt.repository.port';

export function terminalProblem(
  operation: TerminalReceiptOperation,
  code: FrozenTerminalProblemCode,
): FrozenTerminalProblem {
  return {
    kind: operation === 'CAPTURE' ? 'CAPTURE_PROBLEM' : 'RELEASE_PROBLEM',
    status: code === 'order_not_found' ? 404 : 409,
    code,
  };
}

export function terminalSuccess(
  operation: TerminalReceiptOperation,
  locked: LockedTerminalOrder,
  reservation: AttemptReservation,
): FrozenTerminalSuccess {
  const { order, attempt } = locked;
  return {
    kind: operation === 'CAPTURE' ? 'CAPTURE_SUCCESS' : 'RELEASE_SUCCESS',
    status: 200,
    code: operation === 'CAPTURE' ? 'captured' : 'released',
    orderId: order.id,
    currencyCode: order.currencyCode,
    totalMinorUnits: order.totalMinorUnits,
    reservation: {
      reservationId: reservation.id,
      attemptId: reservation.attemptId,
      accountId: reservation.accountId,
      reservedAt: reservation.reservedAt,
      expiresAt: attempt.expiresAt,
      capturedAt: reservation.capturedAt,
      releasedAt: reservation.releasedAt,
      expiredAt: reservation.expiredAt,
    },
  };
}

export function frozenTerminalOutcome(
  receipt: CommerceReceipt,
  operation: TerminalReceiptOperation,
): FrozenTerminalOutcome {
  const { frozenPayload } = receipt;
  const successKind = operation === 'CAPTURE' ? 'CAPTURE_SUCCESS' : 'RELEASE_SUCCESS';
  const problemKind = operation === 'CAPTURE' ? 'CAPTURE_PROBLEM' : 'RELEASE_PROBLEM';
  if (frozenPayload?.kind !== successKind && frozenPayload?.kind !== problemKind) {
    throw new CommerceTerminalInvariantError();
  }
  return frozenPayload;
}

export function toTerminalResult(
  payload: FrozenTerminalOutcome,
  replayed: boolean,
): OrderTerminalResult {
  if (payload.status !== 200) {
    return { kind: 'PROBLEM', payload };
  }
  if (replayed) return { kind: 'REPLAYED', payload };
  return { kind: payload.kind === 'CAPTURE_SUCCESS' ? 'CAPTURED' : 'RELEASED', payload };
}
