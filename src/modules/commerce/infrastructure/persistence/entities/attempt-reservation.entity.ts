import { Column, Entity, PrimaryColumn, Unique } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import type { EntityVersion, MinorUnit, Uuid } from '../../../domain/commerce-receipt.types';
import type { SettlementState } from '../../../domain/settlement-attempt.types';

export interface AttemptReservationRow {
  readonly id: Uuid;
  readonly attempt_id: Uuid;
  readonly order_id: Uuid;
  readonly account_id: Uuid;
  readonly held_minor_units: MinorUnit;
  readonly state: SettlementState;
  readonly reserved_at: Date;
  readonly captured_at: Nullable<Date>;
  readonly released_at: Nullable<Date>;
  readonly expired_at: Nullable<Date>;
  readonly origin_receipt_id: Uuid;
  readonly version: EntityVersion;
}

/** Literal PostgreSQL row for the Commerce AttemptReservation. */
@Entity({ name: 'commerce_attempt_reservations' })
@Unique('uq_commerce_attempt_reservations_attempt', ['attempt_id'])
export class AttemptReservationEntity implements AttemptReservationRow {
  @PrimaryColumn({ type: 'uuid', primaryKeyConstraintName: 'pk_commerce_attempt_reservations' })
  public readonly id!: Uuid;
  @Column({ type: 'uuid' })
  public readonly attempt_id!: Uuid;
  @Column({ type: 'uuid' })
  public readonly order_id!: Uuid;
  @Column({ type: 'uuid' })
  public readonly account_id!: Uuid;
  @Column({ type: 'integer' })
  public readonly held_minor_units!: MinorUnit;
  @Column({ type: 'text' })
  public readonly state!: SettlementState;
  @Column({ type: 'timestamptz' })
  public readonly reserved_at!: Date;
  @Column({ type: 'timestamptz', nullable: true })
  public readonly captured_at!: Nullable<Date>;
  @Column({ type: 'timestamptz', nullable: true })
  public readonly released_at!: Nullable<Date>;
  @Column({ type: 'timestamptz', nullable: true })
  public readonly expired_at!: Nullable<Date>;
  @Column({ type: 'uuid' })
  public readonly origin_receipt_id!: Uuid;
  @Column({ type: 'integer' })
  public readonly version!: EntityVersion;
}
