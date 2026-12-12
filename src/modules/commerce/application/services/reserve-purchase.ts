import type { CatalogCommerceSnapshot } from '../../../catalog/application/contracts/catalog-commerce-snapshot.contracts';
import type { Cart } from '../../domain/cart.types';
import type {
  CommerceReceipt,
  FrozenReserveItem,
  FrozenReserveSuccess,
  MinorUnit,
  UtcInstant,
} from '../../domain/commerce-receipt.types';
import type { FundingAccount } from '../../domain/funding-account.types';
import type { IdFactory } from '../contracts/provision-funding-account.contracts';
import { ReserveCurrentCartInvariantError } from '../helpers/reserve-current-cart.outcomes';
import type { CommerceTransactionScope } from '../interfaces/commerce-transaction.port';

const RESERVATION_LIFETIME_MS = 30 * 60 * 1000;

export interface ReservePurchaseInput {
  readonly scope: CommerceTransactionScope;
  readonly receipt: CommerceReceipt;
  readonly cart: Cart;
  readonly account: FundingAccount;
  readonly snapshots: ReadonlyArray<CatalogCommerceSnapshot>;
  readonly totalMinorUnits: MinorUnit;
  readonly now: UtcInstant;
  readonly ids: IdFactory;
}

/** Writes the admitted purchase using the caller's existing locks and transaction. */
export async function reservePurchase(input: ReservePurchaseInput): Promise<FrozenReserveSuccess> {
  const { scope, receipt, cart, account, snapshots, totalMinorUnits, now, ids } = input;
  const order = await scope.orders.create({
    order: {
      id: ids.create(),
      actorId: receipt.actorId,
      cartId: cart.id,
      currencyCode: account.currencyCode,
      totalMinorUnits,
      status: 'RESERVED',
      createdAt: now,
      updatedAt: now,
      version: 0,
    },
  });
  if (order.kind !== 'CREATED') throw new ReserveCurrentCartInvariantError();

  const items: FrozenReserveItem[] = [];
  for (const [position, snapshot] of snapshots.entries()) {
    const inserted = await scope.orderItems.insert({
      item: {
        id: ids.create(),
        orderId: order.order.id,
        courseId: snapshot.courseId,
        courseRevisionId: snapshot.courseRevisionId,
        unitPriceMinorUnits: snapshot.priceMinorUnits,
        currencyCode: snapshot.currencyCode,
        quantity: 1,
        lineTotalMinorUnits: snapshot.priceMinorUnits,
        position,
      },
    });
    if (inserted.kind !== 'INSERTED') throw new ReserveCurrentCartInvariantError();
    const {
      courseId,
      courseRevisionId,
      unitPriceMinorUnits,
      currencyCode,
      quantity,
      lineTotalMinorUnits,
    } = inserted.item;
    items.push({
      courseId,
      courseRevisionId,
      unitPriceMinorUnits,
      currencyCode,
      quantity,
      lineTotalMinorUnits,
    });
  }

  const terminalTimes = { capturedAt: null, releasedAt: null, expiredAt: null };
  const attempt = await scope.settlementAttempts.create({
    attempt: {
      id: ids.create(),
      orderId: order.order.id,
      state: 'RESERVED',
      expiresAt: new Date(Date.parse(now) + RESERVATION_LIFETIME_MS).toISOString(),
      ...terminalTimes,
      version: 0,
    },
  });
  if (attempt.kind !== 'CREATED') throw new ReserveCurrentCartInvariantError();

  const reservation = await scope.attemptReservations.create({
    reservation: {
      id: ids.create(),
      attemptId: attempt.attempt.id,
      orderId: order.order.id,
      accountId: account.id,
      heldMinorUnits: totalMinorUnits,
      state: 'RESERVED',
      reservedAt: now,
      ...terminalTimes,
      originReceiptId: receipt.id,
      version: 0,
    },
  });
  if (reservation.kind !== 'CREATED') throw new ReserveCurrentCartInvariantError();

  const funding = await scope.fundingAccounts.moveAvailableToHeld({
    accountId: account.id,
    reservationId: reservation.reservation.id,
    amount: totalMinorUnits,
    expectedVersion: account.version,
  });
  if (funding.kind !== 'MOVED') throw new ReserveCurrentCartInvariantError();

  const cleared = await scope.carts.clear({ cartId: cart.id, expectedVersion: cart.version });
  if (cleared.kind !== 'CLEARED') throw new ReserveCurrentCartInvariantError();

  return {
    kind: 'RESERVE_SUCCESS',
    status: 201,
    code: 'reserved',
    orderId: order.order.id,
    currencyCode: order.order.currencyCode,
    totalMinorUnits: order.order.totalMinorUnits,
    items,
    reservation: {
      reservationId: reservation.reservation.id,
      attemptId: reservation.reservation.attemptId,
      accountId: reservation.reservation.accountId,
      reservedAt: reservation.reservation.reservedAt,
      expiresAt: attempt.attempt.expiresAt,
      capturedAt: reservation.reservation.capturedAt,
      releasedAt: reservation.reservation.releasedAt,
      expiredAt: reservation.reservation.expiredAt,
    },
  };
}
