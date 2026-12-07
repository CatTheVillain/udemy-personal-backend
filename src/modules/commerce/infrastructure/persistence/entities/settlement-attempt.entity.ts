import { Column, Entity, PrimaryColumn, Unique } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import type { EntityVersion, Uuid } from '../../../domain/commerce-receipt.types';
import type { SettlementState } from '../../../domain/settlement-attempt.types';

export interface SettlementAttemptRow {
  readonly id: Uuid;
  readonly order_id: Uuid;
  readonly state: SettlementState;
  readonly expires_at: Date;
  readonly captured_at: Nullable<Date>;
  readonly released_at: Nullable<Date>;
  readonly expired_at: Nullable<Date>;
  readonly version: EntityVersion;
}

/** Literal PostgreSQL row for the Commerce SettlementAttempt. */
@Entity({ name: 'commerce_settlement_attempts' })
@Unique('uq_commerce_settlement_attempts_order', ['order_id'])
@Unique('uq_commerce_settlement_attempts_identity', ['id', 'order_id'])
export class SettlementAttemptEntity implements SettlementAttemptRow {
  @PrimaryColumn({ type: 'uuid', primaryKeyConstraintName: 'pk_commerce_settlement_attempts' })
  public readonly id!: Uuid;
  @Column({ type: 'uuid' })
  public readonly order_id!: Uuid;
  @Column({ type: 'text' })
  public readonly state!: SettlementState;
  @Column({ type: 'timestamptz' })
  public readonly expires_at!: Date;
  @Column({ type: 'timestamptz', nullable: true })
  public readonly captured_at!: Nullable<Date>;
  @Column({ type: 'timestamptz', nullable: true })
  public readonly released_at!: Nullable<Date>;
  @Column({ type: 'timestamptz', nullable: true })
  public readonly expired_at!: Nullable<Date>;
  @Column({ type: 'integer' })
  public readonly version!: EntityVersion;
}
