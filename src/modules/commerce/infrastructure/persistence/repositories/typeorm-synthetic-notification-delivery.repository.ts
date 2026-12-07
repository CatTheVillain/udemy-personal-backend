import type { EntityManager } from 'typeorm';

import type {
  RepoRecordDeliveryInput,
  RepoRecordDeliveryResult,
} from '../../../application/contracts/synthetic-notification-delivery.contracts';
import type { SyntheticNotificationDeliveryRepositoryPort } from '../../../application/interfaces/synthetic-notification-delivery.repository.port';
import type { SyntheticNotificationDeliveryRow } from '../entities/synthetic-notification-delivery.entity';
import { SyntheticNotificationDeliveryPersistenceMapper } from '../mappers/synthetic-notification-delivery.persistence-mapper';
import { CommercePersistenceError, CommerceTransactionQuery } from './commerce-transaction-query';

/** Records synthetic delivery once and detects a corrupt digest reuse. */
export class TypeOrmSyntheticNotificationDeliveryRepository implements SyntheticNotificationDeliveryRepositoryPort {
  private readonly sql: CommerceTransactionQuery;
  public constructor(
    manager: EntityManager,
    private readonly mapper: SyntheticNotificationDeliveryPersistenceMapper,
  ) {
    this.sql = new CommerceTransactionQuery(manager);
  }
  public async recordOnce(input: RepoRecordDeliveryInput): Promise<RepoRecordDeliveryResult> {
    const table = `${this.sql.transactionSchema()}.synthetic_notification_deliveries`;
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
    const [existing] = await this.sql.query<SyntheticNotificationDeliveryRow[]>(
      `SELECT * FROM ${table} WHERE dedupe_key = $1 FOR UPDATE`,
      [delivery.dedupe_key],
    );
    if (existing === undefined) throw new CommercePersistenceError();
    const prior = this.mapper.toRecord(existing);
    if (
      !sameUuid(prior.outboxEventId, delivery.outbox_event_id) ||
      prior.payloadDigest !== delivery.payload_digest
    )
      throw new CommercePersistenceError();
    return { kind: 'DUPLICATE' };
  }
}

function sameUuid(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}
