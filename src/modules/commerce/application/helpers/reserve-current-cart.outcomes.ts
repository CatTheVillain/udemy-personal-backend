import type { CatalogSnapshotsFailure } from '../../../catalog/application/contracts/catalog-commerce-snapshot.contracts';
import type {
  FrozenReserveProblem,
  FrozenReserveProblemCode,
  FrozenReserveSuccess,
} from '../../domain/commerce-receipt.types';
import type { ReserveCurrentCartResult } from '../contracts/reserve-current-cart.contracts';

export type FrozenReserveOutcome = FrozenReserveSuccess | FrozenReserveProblem;

export function reserveProblem(code: FrozenReserveProblemCode): FrozenReserveProblem {
  const status = code === 'cart_not_found' || code === 'order_course_not_found' ? 404 : 409;
  return { kind: 'RESERVE_PROBLEM', status, code };
}

export function catalogReserveProblem(failure: CatalogSnapshotsFailure): FrozenReserveProblem {
  switch (failure.reason) {
    case 'COURSE_NOT_FOUND':
      return reserveProblem('order_course_not_found');
    case 'COURSE_NOT_PURCHASABLE':
    case 'COURSE_RESTRICTED':
      return reserveProblem('course_not_purchasable');
    case 'CATALOG_SNAPSHOT_CORRUPT':
      return reserveProblem('catalog_snapshot_unavailable');
  }
}

export function toReserveResult(payload: FrozenReserveOutcome): ReserveCurrentCartResult {
  return payload.kind === 'RESERVE_SUCCESS'
    ? { kind: 'RESERVED', payload }
    : { kind: 'PROBLEM', payload };
}

/** Unexpected use-case state aborts the outer transaction and maps to a generic HTTP 500. */
export class ReserveCurrentCartInvariantError extends Error {
  public constructor() {
    super('Commerce Cart reservation invariant failed.');
    this.name = 'ReserveCurrentCartInvariantError';
  }
}
