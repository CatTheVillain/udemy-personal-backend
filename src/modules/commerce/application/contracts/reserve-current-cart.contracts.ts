import type {
  FrozenReserveProblem,
  FrozenReserveSuccess,
  IdempotencyKey,
  Uuid,
} from '../../domain/commerce-receipt.types';
import type { RequiredServerFundingConfiguration } from './provision-funding-account.contracts';

/** The business clock is only consulted for a fresh, admitted reserve. */
export const COMMERCE_RESERVE_CLOCK = Symbol('CommerceReserveClock');

export interface ReserveCurrentCartInput {
  readonly actorId: Uuid;
  readonly idempotencyKey: IdempotencyKey;
}

export interface ReserveCurrentCartResultReserved {
  readonly kind: 'RESERVED';
  readonly payload: FrozenReserveSuccess;
}

export interface ReserveCurrentCartResultProblem {
  readonly kind: 'PROBLEM';
  readonly payload: FrozenReserveProblem;
}

export type ReserveCurrentCartResult =
  ReserveCurrentCartResultReserved | ReserveCurrentCartResultProblem;

export interface CommerceReserveConfiguration {
  getRequired(): RequiredServerFundingConfiguration;
}
