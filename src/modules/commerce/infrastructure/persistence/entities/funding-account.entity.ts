import { Column, Entity, PrimaryColumn, Unique } from 'typeorm';

import type {
  CurrencyCode,
  EntityVersion,
  MinorUnit,
  Uuid,
} from '../../../domain/commerce-receipt.types';

export interface FundingAccountRow {
  readonly id: Uuid;
  readonly actor_id: Uuid;
  readonly currency_code: CurrencyCode;
  readonly initial_minor_units: MinorUnit;
  readonly available_minor_units: MinorUnit;
  readonly held_minor_units: MinorUnit;
  readonly captured_minor_units: MinorUnit;
  readonly created_at: Date;
  readonly updated_at: Date;
  readonly version: EntityVersion;
}

/** Literal PostgreSQL row for the Commerce funding account. */
@Entity({ name: 'commerce_funding_accounts' })
@Unique('uq_commerce_funding_accounts_actor_currency', ['actor_id', 'currency_code'])
export class FundingAccountEntity implements FundingAccountRow {
  @PrimaryColumn({ type: 'uuid', primaryKeyConstraintName: 'pk_commerce_funding_accounts' })
  public readonly id!: Uuid;
  @Column({ type: 'uuid' }) public readonly actor_id!: Uuid;
  @Column({ type: 'text' }) public readonly currency_code!: CurrencyCode;
  @Column({ type: 'integer' }) public readonly initial_minor_units!: MinorUnit;
  @Column({ type: 'integer' }) public readonly available_minor_units!: MinorUnit;
  @Column({ type: 'integer' }) public readonly held_minor_units!: MinorUnit;
  @Column({ type: 'integer' }) public readonly captured_minor_units!: MinorUnit;
  @Column({ type: 'timestamptz' }) public readonly created_at!: Date;
  @Column({ type: 'timestamptz' }) public readonly updated_at!: Date;
  @Column({ type: 'integer' }) public readonly version!: EntityVersion;
}
