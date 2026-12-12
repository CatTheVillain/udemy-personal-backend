import type { Nullable, Optional } from '#shared/types/absence.types';
import { isUuid } from '#shared/validation/uuid.validation';
import type { CommerceOrderRevisionLockHint } from '../../../../catalog/application/contracts/catalog-commerce-snapshot.contracts';
import type { AttemptReservationExpiryCandidate } from '../../../application/contracts/attempt-reservation.contracts';
import type { ActorScopedTerminalRoutingReadModel } from '../../../application/contracts/order.contracts';
import type { Uuid } from '../../../domain/commerce-receipt.types';
import {
  CommercePersistenceInvariantError,
  formatCommerceInstant,
} from './commerce-persistence-values';

export interface CommerceTerminalRoutingRow {
  readonly order_id: unknown;
  readonly actor_id: unknown;
  readonly attempt_id: unknown;
  readonly reservation_id: unknown;
  readonly account_id: unknown;
  readonly origin_receipt_id: unknown;
  readonly order_item_id: unknown;
  readonly item_course_id: unknown;
  readonly item_course_revision_id: unknown;
}

export interface CommerceExpiryCandidateRow extends CommerceTerminalRoutingRow {
  readonly reservation_state: unknown;
  readonly attempt_state: unknown;
  readonly expires_at: Date;
}

interface CommerceRoutingBinding {
  readonly orderId: Uuid;
  readonly actorId: Uuid;
  readonly attemptId: Uuid;
  readonly reservationId: Uuid;
  readonly accountId: Uuid;
  readonly originReceiptId: Uuid;
}

interface AccumulatedExpiryCandidate extends AttemptReservationExpiryCandidate {
  readonly orderItems: CommerceOrderRevisionLockHint[];
  readonly orderItemIds?: Uuid[];
}

/** Maps persisted identities and folds the ordered item rows in each nonlocking projection. */
export class CommerceRoutingPersistenceMapper {
  public toTerminalRouting(
    rows: ReadonlyArray<CommerceTerminalRoutingRow>,
    includeOrderItemIds: boolean,
  ): Nullable<ActorScopedTerminalRoutingReadModel> {
    const first = rows[0];
    if (first === undefined) return null;
    const binding = readBinding(first);
    const immutableOrderItems: CommerceOrderRevisionLockHint[] = [];
    const orderItemIds = includeOrderItemIds ? [] : undefined;
    for (const row of rows) appendItemHint(row, immutableOrderItems, orderItemIds);
    return orderItemIds === undefined
      ? { ...binding, immutableOrderItems }
      : { ...binding, immutableOrderItems, orderItemIds };
  }

  public toExpiryCandidates(
    rows: ReadonlyArray<CommerceExpiryCandidateRow>,
    includeOrderItemIds: boolean,
  ): ReadonlyArray<AttemptReservationExpiryCandidate> {
    const candidates = new Map<Uuid, AccumulatedExpiryCandidate>();
    for (const row of rows) {
      if (!isUuid(row.reservation_id)) throw new CommercePersistenceInvariantError();
      let candidate = candidates.get(row.reservation_id);
      if (candidate === undefined) {
        if (row.reservation_state !== 'RESERVED' || row.attempt_state !== 'RESERVED') {
          throw new CommercePersistenceInvariantError();
        }
        candidate = {
          ...readBinding(row),
          reservationState: row.reservation_state,
          attemptState: row.attempt_state,
          expiresAt: formatCommerceInstant(row.expires_at),
          orderItems: [],
          ...(includeOrderItemIds ? { orderItemIds: [] } : {}),
        };
        candidates.set(candidate.reservationId, candidate);
      }
      appendItemHint(row, candidate.orderItems, candidate.orderItemIds);
    }
    return [...candidates.values()];
  }
}

function readBinding(row: CommerceTerminalRoutingRow): CommerceRoutingBinding {
  if (
    !isUuid(row.order_id) ||
    !isUuid(row.actor_id) ||
    !isUuid(row.attempt_id) ||
    !isUuid(row.reservation_id) ||
    !isUuid(row.account_id) ||
    !isUuid(row.origin_receipt_id)
  ) {
    throw new CommercePersistenceInvariantError();
  }
  return {
    orderId: row.order_id,
    actorId: row.actor_id,
    attemptId: row.attempt_id,
    reservationId: row.reservation_id,
    accountId: row.account_id,
    originReceiptId: row.origin_receipt_id,
  };
}

function appendItemHint(
  row: CommerceTerminalRoutingRow,
  items: CommerceOrderRevisionLockHint[],
  ids: Optional<Uuid[]>,
): void {
  const { item_course_id: courseId, item_course_revision_id: courseRevisionId } = row;
  if (courseId === null && courseRevisionId === null) return;
  if (!isUuid(courseId) || !isUuid(courseRevisionId)) throw new CommercePersistenceInvariantError();
  items.push({ courseId, courseRevisionId });
  if (ids !== undefined) {
    if (!isUuid(row.order_item_id)) throw new CommercePersistenceInvariantError();
    ids.push(row.order_item_id);
  }
}
