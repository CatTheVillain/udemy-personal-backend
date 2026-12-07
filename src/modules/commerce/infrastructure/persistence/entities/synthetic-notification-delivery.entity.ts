import { Column, Entity, PrimaryColumn, Unique } from 'typeorm';

import type { OutboxDedupeKey } from '../../../domain/commerce-outbox-event.types';
import type { Uuid } from '../../../domain/commerce-receipt.types';
import type { PayloadDigest } from '../../../domain/synthetic-notification-delivery.types';

export interface SyntheticNotificationDeliveryRow {
  readonly id: Uuid;
  readonly outbox_event_id: Uuid;
  readonly dedupe_key: OutboxDedupeKey;
  readonly payload_digest: PayloadDigest;
  readonly delivered_at: Date;
}

/** Literal ORM representation of one accepted synthetic notification delivery. */
@Entity({ name: 'synthetic_notification_deliveries' })
@Unique('uq_synthetic_notification_deliveries_dedupe_key', ['dedupe_key'])
export class SyntheticNotificationDeliveryEntity implements SyntheticNotificationDeliveryRow {
  @PrimaryColumn({ type: 'uuid', primaryKeyConstraintName: 'pk_synthetic_notification_deliveries' })
  public readonly id!: Uuid;
  @Column({ type: 'uuid' }) public readonly outbox_event_id!: Uuid;
  @Column({ type: 'uuid' }) public readonly dedupe_key!: OutboxDedupeKey;
  @Column({ type: 'text' }) public readonly payload_digest!: PayloadDigest;
  @Column({ type: 'timestamptz' }) public readonly delivered_at!: Date;
}
