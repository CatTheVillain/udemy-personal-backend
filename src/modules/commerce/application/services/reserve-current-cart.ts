import type { CatalogCommerceSnapshot } from '../../../catalog/application/contracts/catalog-commerce-snapshot.contracts';
import type { CommerceReceipt } from '../../domain/commerce-receipt.types';
import type { Clock, IdFactory } from '../contracts/provision-funding-account.contracts';
import type {
  CommerceReserveConfiguration,
  ReserveCurrentCartInput,
  ReserveCurrentCartResult,
} from '../contracts/reserve-current-cart.contracts';
import {
  catalogReserveProblem,
  ReserveCurrentCartInvariantError,
  reserveProblem,
  toReserveResult,
  type FrozenReserveOutcome,
} from '../helpers/reserve-current-cart.outcomes';
import { reserveRequestFingerprint } from '../helpers/reserve-request-fingerprint';
import type {
  CommerceTransactionPort,
  CommerceTransactionScope,
} from '../interfaces/commerce-transaction.port';
import { reservePurchase } from './reserve-purchase';

const MAX_ORDER_TOTAL_MINOR_UNITS = 2147483647n;

export interface ReserveCurrentCartDependencies {
  readonly transactions: CommerceTransactionPort;
  readonly clock: Clock;
  readonly ids: IdFactory;
  readonly configuration: CommerceReserveConfiguration;
}

/** Reserves the Cart atomically or returns its prior frozen receipt outcome. */
export class ReserveCurrentCart {
  public constructor(private readonly dependencies: ReserveCurrentCartDependencies) {}

  public execute(input: ReserveCurrentCartInput): Promise<ReserveCurrentCartResult> {
    const actorId = input.actorId.toLowerCase();
    return this.dependencies.transactions.run({
      execute: async (scope) => {
        // Even a concurrent replay reaches the receipt before consulting current business state.
        const admission = await scope.receipts.admit({
          reserve: {
            id: this.dependencies.ids.create(),
            actorId,
            idempotencyKey: input.idempotencyKey,
            requestFingerprint: reserveRequestFingerprint(actorId),
          },
        });
        switch (admission.kind) {
          case 'EXACT_REPLAY':
            return toReserveResult(reserveOutcomeOf(admission.receipt));
          case 'MISMATCH':
            return toReserveResult(reserveProblem('idempotency_key_conflict'));
          case 'PENDING_BUSY':
            return toReserveResult(reserveProblem('idempotency_key_busy'));
          case 'INSERTED': {
            const payload = await this.reserveNewCart(scope, admission.receipt);
            const completed = await scope.receipts.complete({
              receiptId: admission.receipt.id,
              expectedVersion: admission.receipt.version,
              payload,
            });
            if (completed.kind !== 'COMPLETED') throw new ReserveCurrentCartInvariantError();
            return toReserveResult(reserveOutcomeOf(completed.receipt));
          }
        }
      },
    });
  }

  private async reserveNewCart(
    scope: CommerceTransactionScope,
    receipt: CommerceReceipt,
  ): Promise<FrozenReserveOutcome> {
    const { actorId } = receipt;
    const { currencyCode } = this.dependencies.configuration.getRequired();
    const cart = await scope.carts.lockCurrent({ actorId });
    if (cart === null) return reserveProblem('cart_not_found');

    const items = await scope.cartItems.listLocked({ cartId: cart.id });
    if (items.length === 0) return reserveProblem('cart_empty');
    const courseIds = items.map(({ courseId }) => courseId).sort();
    const catalog = await scope.catalogCommerce.lockPurchasableSnapshots({ actorId, courseIds });
    if (catalog.kind === 'FAILURE') return catalogReserveProblem(catalog);

    const { snapshots } = catalog;
    assertFullCartSnapshots(courseIds, snapshots);
    if (snapshots.some((item) => item.currencyCode !== currencyCode)) {
      return reserveProblem('currency_mismatch');
    }
    const total = snapshots.reduce((sum, item) => sum + BigInt(item.priceMinorUnits), 0n);
    if (total > MAX_ORDER_TOTAL_MINOR_UNITS) return reserveProblem('order_total_out_of_range');
    const totalMinorUnits = Number(total);

    const account = await scope.fundingAccounts.findForReserveLocked({ actorId, currencyCode });
    if (account === null) return reserveProblem('funding_account_unavailable');
    if (account.currencyCode !== currencyCode) return reserveProblem('currency_mismatch');
    if (account.availableMinorUnits < totalMinorUnits) return reserveProblem('insufficient_funds');

    // Start the fixed expiry window only once these locks and admission checks have succeeded.
    return reservePurchase({
      scope,
      receipt,
      cart,
      account,
      snapshots,
      totalMinorUnits,
      now: this.dependencies.clock.now(),
      ids: this.dependencies.ids,
    });
  }
}

function reserveOutcomeOf(receipt: CommerceReceipt): FrozenReserveOutcome {
  const { frozenPayload } = receipt;
  if (frozenPayload?.kind !== 'RESERVE_SUCCESS' && frozenPayload?.kind !== 'RESERVE_PROBLEM') {
    throw new ReserveCurrentCartInvariantError();
  }
  return frozenPayload;
}

function assertFullCartSnapshots(
  courseIds: readonly string[],
  snapshots: ReadonlyArray<CatalogCommerceSnapshot>,
): void {
  if (
    courseIds.length !== snapshots.length ||
    snapshots.some((snapshot, index) => snapshot.courseId !== courseIds[index])
  ) {
    throw new ReserveCurrentCartInvariantError();
  }
}
