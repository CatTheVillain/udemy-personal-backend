import type { EntityManager } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import type {
  RepoRecordDeliveryInput,
  RepoRecordDeliveryResult,
} from '../../../application/contracts/synthetic-notification-delivery.contracts';
import type { SyntheticNotificationDispatchRepositoryPort } from '../../../application/interfaces/commerce-outbox-dispatch-transaction.port';
import type { Uuid } from '../../../domain/commerce-receipt.types';
import type { SyntheticNotificationDelivery } from '../../../domain/synthetic-notification-delivery.types';
import type { SyntheticNotificationDeliveryRow } from '../entities/synthetic-notification-delivery.entity';
import { SyntheticNotificationDeliveryPersistenceMapper } from '../mappers/synthetic-notification-delivery.persistence-mapper';
import { CommercePersistenceError, CommerceTransactionQuery } from './commerce-transaction-query';

/** Records synthetic delivery once and detects a corrupt digest reuse. */
export class TypeOrmSyntheticNotificationDeliveryRepository implements SyntheticNotificationDispatchRepositoryPort {
  private readonly sql: CommerceTransactionQuery;
  public constructor(
    manager: EntityManager,
    private readonly mapper: SyntheticNotificationDeliveryPersistenceMapper,
  ) {
    this.sql = new CommerceTransactionQuery(manager);
  }
  public async recordOnce(input: RepoRecordDeliveryInput): Promise<RepoRecordDeliveryResult> {
    const table = this.table();
    const delivery = this.mapper.toRow(input.delivery);
    const [inserted] = await this.sql.query<SyntheticNotificationDeliveryRow[]>(
      `INSERT INTO ${table} (id, outbox_event_id, dedupe_key, payload_digest, delivered_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (dedupe_key) DO NOTHING RETURNING *`,
      [
        delivery.id,
        delivery.outbox_event_id,
        delivery.dedupe_key,
        delivery.payload_digest,
        delivery.delivered_at,
      ],
    );
    if (inserted !== undefined) return { kind: 'RECORDED' };
    const prior = await this.findByEventId(delivery.dedupe_key);
    if (
      prior === null ||
      !sameUuid(prior.outboxEventId, delivery.outbox_event_id) ||
      prior.payloadDigest !== delivery.payload_digest
    )
      throw new CommercePersistenceError();
    return { kind: 'DUPLICATE' };
  }

  public async findByEventId(eventId: Uuid): Promise<Nullable<SyntheticNotificationDelivery>> {
    const [row] = await this.sql.query<SyntheticNotificationDeliveryRow[]>(
      `SELECT * FROM ${this.table()} WHERE dedupe_key = $1 FOR UPDATE`,
      [eventId],
    );
    return row === undefined ? null : this.mapper.toRecord(row);
  }

  private table(): string {
    return `${this.sql.transactionSchema()}.synthetic_notification_deliveries`;
  }
}

function sameUuid(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}
