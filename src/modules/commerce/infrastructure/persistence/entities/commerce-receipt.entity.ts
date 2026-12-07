import { Column, Entity, PrimaryColumn, Unique } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import type {
  CommerceOperation,
  EntityVersion,
  IdempotencyKey,
  ReceiptState,
  RequestFingerprint,
  Uuid,
} from '../../../domain/commerce-receipt.types';

export interface CommerceReceiptRow {
  readonly id: Uuid;
  readonly actor_id: Uuid;
  readonly idempotency_key: IdempotencyKey;
  readonly operation: CommerceOperation;
  readonly request_fingerprint: RequestFingerprint;
  readonly state: ReceiptState;
  readonly frozen_payload_json: Nullable<string>;
  readonly created_at: Date;
  readonly completed_at: Nullable<Date>;
  readonly version: EntityVersion;
}

/** Literal TypeORM representation of the Commerce receipt row. */
@Entity({ name: 'commerce_receipts' })
@Unique('uq_commerce_receipts_actor_key', ['actor_id', 'idempotency_key'])
export class CommerceReceiptEntity implements CommerceReceiptRow {
  @PrimaryColumn({ type: 'uuid', primaryKeyConstraintName: 'pk_commerce_receipts' })
  public readonly id!: Uuid;
  @Column({ type: 'uuid' }) public readonly actor_id!: Uuid;
  @Column({ type: 'varchar', length: 128 }) public readonly idempotency_key!: IdempotencyKey;
  @Column({ type: 'text' }) public readonly operation!: CommerceOperation;
  @Column({ type: 'text' }) public readonly request_fingerprint!: RequestFingerprint;
  @Column({ type: 'text' }) public readonly state!: ReceiptState;
  @Column({ type: 'text', nullable: true }) public readonly frozen_payload_json!: Nullable<string>;
  @Column({ type: 'timestamptz' }) public readonly created_at!: Date;
  @Column({ type: 'timestamptz', nullable: true }) public readonly completed_at!: Nullable<Date>;
  @Column({ type: 'integer' }) public readonly version!: EntityVersion;
}
