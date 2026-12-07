import { Column, Entity, PrimaryColumn, Unique } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import type {
  OutboxAttemptCount,
  OutboxDedupeKey,
  OutboxFailureCode,
  OutboxPayloadVersion,
  OutboxState,
} from '../../../domain/commerce-outbox-event.types';
import type { EntityVersion, Uuid } from '../../../domain/commerce-receipt.types';

export interface CommerceOutboxEventRow {
  readonly id: Uuid;
  readonly order_id: Uuid;
  readonly dedupe_key: OutboxDedupeKey;
  readonly payload_version: OutboxPayloadVersion;
  readonly payload_json: string;
  readonly state: OutboxState;
  readonly owner_token: Nullable<Uuid>;
  readonly lease_expires_at: Nullable<Date>;
  readonly attempt_count: OutboxAttemptCount;
  readonly next_attempt_at: Date;
  readonly delivered_at: Nullable<Date>;
  readonly permanent_failure_code: Nullable<OutboxFailureCode>;
  readonly last_failure_code: Nullable<OutboxFailureCode>;
  readonly created_at: Date;
  readonly updated_at: Date;
  readonly version: EntityVersion;
}

/** Literal ORM representation of a captured Commerce notification event. */
@Entity({ name: 'commerce_outbox_events' })
@Unique('uq_commerce_outbox_events_dedupe_key', ['dedupe_key'])
export class CommerceOutboxEventEntity implements CommerceOutboxEventRow {
  @PrimaryColumn({ type: 'uuid', primaryKeyConstraintName: 'pk_commerce_outbox_events' })
  public readonly id!: Uuid;
  @Column({ type: 'uuid' }) public readonly order_id!: Uuid;
  @Column({ type: 'text' }) public readonly dedupe_key!: OutboxDedupeKey;
  @Column({ type: 'integer' }) public readonly payload_version!: OutboxPayloadVersion;
  @Column({ type: 'text' }) public readonly payload_json!: string;
  @Column({ type: 'text' }) public readonly state!: OutboxState;
  @Column({ type: 'uuid', nullable: true }) public readonly owner_token!: Nullable<Uuid>;
  @Column({ type: 'timestamptz', nullable: true })
  public readonly lease_expires_at!: Nullable<Date>;
  @Column({ type: 'integer' }) public readonly attempt_count!: OutboxAttemptCount;
  @Column({ type: 'timestamptz' }) public readonly next_attempt_at!: Date;
  @Column({ type: 'timestamptz', nullable: true }) public readonly delivered_at!: Nullable<Date>;
  @Column({ type: 'text', nullable: true })
  public readonly permanent_failure_code!: Nullable<OutboxFailureCode>;
  @Column({ type: 'text', nullable: true })
  public readonly last_failure_code!: Nullable<OutboxFailureCode>;
  @Column({ type: 'timestamptz' }) public readonly created_at!: Date;
  @Column({ type: 'timestamptz' }) public readonly updated_at!: Date;
  @Column({ type: 'integer' }) public readonly version!: EntityVersion;
}
