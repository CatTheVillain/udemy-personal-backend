import type { EntityManager } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import type { MinorUnit, Uuid } from '../../../domain/commerce-receipt.types';
import type { FundingAccount } from '../../../domain/funding-account.types';
import type { CommerceReceiptRow } from '../entities/commerce-receipt.entity';
import { CommerceReceiptPersistenceMapper } from '../mappers/commerce-receipt.persistence-mapper';

export type ReserveMovement = 'RESERVE';
export type HeldMovement = 'CAPTURE' | 'RELEASE';
export type FundingMovement = ReserveMovement | HeldMovement;

interface ReservationBindingRow {
  readonly id: Uuid;
  readonly attempt_id: Uuid;
  readonly order_id: Uuid;
  readonly account_id: Uuid;
  readonly origin_receipt_id: Uuid;
  readonly held_minor_units: MinorUnit;
}

/** Validates the real reservation graph and its origin while the caller holds the account lock. */
export class FundingReservationBinding {
  private readonly receiptMapper = new CommerceReceiptPersistenceMapper();

  public constructor(private readonly manager: EntityManager) {}

  public async lockAmount(
    schema: string,
    reservationId: Uuid,
    account: FundingAccount,
    movement: FundingMovement,
  ): Promise<Nullable<MinorUnit>> {
    const [reservation] = await this.manager.query<ReservationBindingRow[]>(
      `SELECT reservation.id, reservation.attempt_id, reservation.order_id, reservation.account_id,
              reservation.origin_receipt_id, reservation.held_minor_units
       FROM ${schema}.commerce_attempt_reservations AS reservation
       JOIN ${schema}.commerce_settlement_attempts AS attempt
         ON attempt.id = reservation.attempt_id AND attempt.order_id = reservation.order_id
       JOIN ${schema}.commerce_orders AS purchase ON purchase.id = reservation.order_id
       WHERE reservation.id = $1 AND reservation.account_id = $2 AND reservation.state = 'RESERVED'
         AND purchase.actor_id = $3 AND purchase.currency_code = $4
         AND purchase.total_minor_units = reservation.held_minor_units
       FOR UPDATE OF reservation`,
      [reservationId, account.id, account.actorId, account.currencyCode],
    );
    if (reservation === undefined) return null;

    // The caller admitted or locked this exact receipt earlier in the transaction's lock order.
    const [row] = await this.manager.query<CommerceReceiptRow[]>(
      `SELECT * FROM ${schema}.commerce_receipts WHERE id = $1`,
      [reservation.origin_receipt_id],
    );
    if (row === undefined) return null;
    const receipt = this.receiptMapper.toRecord(row);
    if (receipt.actorId !== account.actorId || receipt.operation !== 'RESERVE') return null;
    if (movement === 'RESERVE') {
      return receipt.state === 'PENDING' ? reservation.held_minor_units : null;
    }

    const frozen = receipt.frozenPayload;
    if (
      receipt.state !== 'COMPLETED' ||
      frozen?.kind !== 'RESERVE_SUCCESS' ||
      frozen.orderId.toLowerCase() !== reservation.order_id ||
      frozen.reservation.reservationId.toLowerCase() !== reservation.id ||
      frozen.reservation.attemptId.toLowerCase() !== reservation.attempt_id ||
      frozen.reservation.accountId.toLowerCase() !== reservation.account_id
    ) {
      return null;
    }
    return reservation.held_minor_units;
  }
}
