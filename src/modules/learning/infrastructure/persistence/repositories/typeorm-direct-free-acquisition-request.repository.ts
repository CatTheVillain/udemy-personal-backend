import type { EntityManager } from 'typeorm';
import type { Nullable } from '#shared/types/absence.types';
import {
  DirectFreeAcquisitionUnavailableError,
  type DirectFreeRequestKey,
  type DirectFreeTerminalRequest,
} from '../../../application/contracts/direct-free-acquisition.contracts';
import type { DirectFreeAcquisitionRequestRepository } from '../../../application/interfaces/direct-free-acquisition-transaction.port';
import { DirectFreeAcquisitionRequestEntity } from '../entities/direct-free-acquisition-request.entity';
import { DirectFreeAcquisitionRequestPersistenceMapper } from '../mappers/direct-free-acquisition-request.persistence-mapper';

const DIRECT_FREE_REQUEST_LOCK_NAMESPACE = 0x4c444652;

export class TypeOrmDirectFreeAcquisitionRequestRepository implements DirectFreeAcquisitionRequestRepository {
  private readonly mapper = new DirectFreeAcquisitionRequestPersistenceMapper();

  public constructor(private readonly manager: EntityManager) {}

  public async lockKey(key: DirectFreeRequestKey): Promise<void> {
    // Hash collisions may serialize unrelated requests. Lookups still compare the full UUID pair.
    await this.manager.query('SELECT pg_advisory_xact_lock($1::integer, hashtext($2::text))', [
      DIRECT_FREE_REQUEST_LOCK_NAMESPACE,
      `${key.learnerId}:${key.idempotencyKey}`,
    ]);
  }

  public async findTerminal(
    key: DirectFreeRequestKey,
  ): Promise<Nullable<DirectFreeTerminalRequest>> {
    const row = await this.manager.getRepository(DirectFreeAcquisitionRequestEntity).findOneBy({
      learnerId: key.learnerId,
      idempotencyKey: key.idempotencyKey,
    });
    return row === null ? null : this.mapper.toTerminal(row);
  }

  public async insertTerminal(terminal: DirectFreeTerminalRequest): Promise<void> {
    const result = await this.manager
      .createQueryBuilder()
      .insert()
      .into(DirectFreeAcquisitionRequestEntity)
      .values(this.mapper.toRow(terminal))
      .onConflict('(learner_id, idempotency_key) DO NOTHING')
      .returning(['enrollmentId'])
      .updateEntity(false)
      .execute();
    const rows: unknown = result.raw;
    if (!Array.isArray(rows) || rows.length !== 1) {
      // A conflict here violates the key-lock protocol. Roll back any preceding seal or grant.
      throw new DirectFreeAcquisitionUnavailableError();
    }
  }
}
