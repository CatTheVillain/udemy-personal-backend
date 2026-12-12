import type { Optional } from '#shared/types/absence.types';
import type { CommerceOrderRevisionLockHint } from '../../../catalog/application/contracts/catalog-commerce-snapshot.contracts';
import type { FrozenReserveSuccess } from '../../domain/commerce-receipt.types';
import type { OrderItem } from '../../domain/order-item.types';
import type { ActorScopedTerminalRoutingReadModel } from '../contracts/order.contracts';
import {
  CommerceTerminalInvariantError,
  type LockedTerminalOrder,
} from '../contracts/order-terminal.contracts';
import type { CommerceTransactionScope } from '../interfaces/commerce-transaction.port';

/** Rechecks the nonlocking hint under the common origin → Catalog → Commerce lock order. */
export async function lockTerminalOrder(
  scope: CommerceTransactionScope,
  hint: ActorScopedTerminalRoutingReadModel,
): Promise<LockedTerminalOrder> {
  const origin = await scope.receipts.findLocked({ receiptId: hint.originReceiptId });
  const frozen = origin?.frozenPayload;
  if (
    origin?.actorId !== hint.actorId ||
    origin.operation !== 'RESERVE' ||
    origin.state !== 'COMPLETED' ||
    frozen?.kind !== 'RESERVE_SUCCESS' ||
    frozen.orderId.toLowerCase() !== hint.orderId ||
    frozen.reservation.reservationId.toLowerCase() !== hint.reservationId ||
    frozen.reservation.attemptId.toLowerCase() !== hint.attemptId ||
    frozen.reservation.accountId.toLowerCase() !== hint.accountId
  ) {
    throw new CommerceTerminalInvariantError();
  }

  const historical = await scope.historicalOrderSnapshots.lockImmutableOrderSnapshots({
    orderItems: hint.immutableOrderItems,
  });
  const order = await scope.orders.findLocked({ orderId: hint.orderId });
  if (order === null || order.actorId !== hint.actorId) {
    throw new CommerceTerminalInvariantError();
  }
  const items = await scope.orderItems.listLocked({ orderId: order.id });
  const account = await scope.fundingAccounts.findLocked({
    actorId: order.actorId,
    currencyCode: order.currencyCode,
  });
  const reservation = await scope.attemptReservations.findLocked({
    reservationId: hint.reservationId,
  });
  const attempt = await scope.settlementAttempts.findLocked({ attemptId: hint.attemptId });
  if (
    account?.id !== hint.accountId ||
    reservation?.orderId !== order.id ||
    reservation.accountId !== account.id ||
    reservation.originReceiptId !== origin.id ||
    reservation.heldMinorUnits !== order.totalMinorUnits ||
    reservation.reservedAt !== frozen.reservation.reservedAt ||
    attempt?.orderId !== order.id ||
    attempt.expiresAt !== frozen.reservation.expiresAt ||
    reservation.attemptId !== attempt.id ||
    order.status !== reservation.state ||
    attempt.state !== reservation.state ||
    reservation.capturedAt !== attempt.capturedAt ||
    reservation.releasedAt !== attempt.releasedAt ||
    reservation.expiredAt !== attempt.expiredAt ||
    order.currencyCode !== frozen.currencyCode ||
    order.totalMinorUnits !== frozen.totalMinorUnits
  ) {
    throw new CommerceTerminalInvariantError();
  }

  assertImmutableItems(items, hint, frozen);
  // The seal may only consume exact pairs derived from the rechecked, locked OrderItems.
  const revisions = canonicalRevisions(items);
  if (
    historical.snapshots.length !== revisions.length ||
    revisions.some((revision, index) => !sameRevision(revision, historical.snapshots[index]))
  ) {
    throw new CommerceTerminalInvariantError();
  }
  return { order, items, revisions, account, reservation, attempt };
}

function assertImmutableItems(
  items: ReadonlyArray<OrderItem>,
  hint: ActorScopedTerminalRoutingReadModel,
  frozen: FrozenReserveSuccess,
): void {
  if (
    items.length === 0 ||
    items.length !== hint.orderItemIds?.length ||
    items.length !== hint.immutableOrderItems.length ||
    items.length !== frozen.items.length
  ) {
    throw new CommerceTerminalInvariantError();
  }
  for (const [index, item] of items.entries()) {
    const frozenItem = frozen.items[index];
    if (
      item.id !== hint.orderItemIds[index] ||
      !sameRevision(item, hint.immutableOrderItems[index]) ||
      frozenItem === undefined ||
      !sameRevision(item, frozenItem) ||
      item.currencyCode !== frozenItem.currencyCode ||
      item.unitPriceMinorUnits !== frozenItem.unitPriceMinorUnits ||
      item.quantity !== frozenItem.quantity ||
      item.lineTotalMinorUnits !== frozenItem.lineTotalMinorUnits
    ) {
      throw new CommerceTerminalInvariantError();
    }
  }
}

function canonicalRevisions(
  items: ReadonlyArray<OrderItem>,
): ReadonlyArray<CommerceOrderRevisionLockHint> {
  const pairs = new Map<string, CommerceOrderRevisionLockHint>();
  for (const item of items) {
    const courseId = item.courseId.toLowerCase();
    const courseRevisionId = item.courseRevisionId.toLowerCase();
    pairs.set(`${courseId}:${courseRevisionId}`, { courseId, courseRevisionId });
  }
  return [...pairs.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([, pair]) => pair);
}

function sameRevision(
  left: CommerceOrderRevisionLockHint,
  right: Optional<CommerceOrderRevisionLockHint>,
): boolean {
  return (
    right !== undefined &&
    left.courseId.toLowerCase() === right.courseId.toLowerCase() &&
    left.courseRevisionId.toLowerCase() === right.courseRevisionId.toLowerCase()
  );
}
