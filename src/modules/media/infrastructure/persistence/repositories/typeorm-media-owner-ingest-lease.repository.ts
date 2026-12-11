import { EntityManager, Repository } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';

import { MediaOwnerIngestLeaseEntity } from '../entities/media-owner-ingest-lease.entity';

const WORK_LIMIT_MS = 270_000;
const LEASE_LIMIT_MS = 300_000;

interface DatabaseTimeRow {
  readonly now: Date;
}

export class TypeOrmMediaOwnerIngestLeaseRepository {
  private readonly leases: Repository<MediaOwnerIngestLeaseEntity>;

  public constructor(private readonly manager: EntityManager) {
    this.leases = manager.getRepository(MediaOwnerIngestLeaseEntity);
  }

  public async lock(ownerId: string): Promise<Nullable<MediaOwnerIngestLeaseEntity>> {
    return this.leases.findOne({ where: { ownerId }, lock: { mode: 'pessimistic_write' } });
  }

  /** PostgreSQL time is sampled after locking the operation and its owner lane. */
  public async databaseNow(): Promise<Date> {
    const rows: DatabaseTimeRow[] = await this.manager.query('SELECT clock_timestamp() AS now');
    const row = rows[0];
    if (row === undefined) throw new Error('Media database clock unavailable.');
    return row.now;
  }

  public async reserve(
    ownerId: string,
    operationId: string,
    admissionToken: string,
    now: Date,
  ): Promise<Date> {
    const workEndsAt = new Date(now.getTime() + WORK_LIMIT_MS);
    // Identity's locked User serializes owner reservations even when the lease row is absent.
    await this.leases.save({
      ownerId,
      operationId,
      admissionToken,
      workEndsAt,
      expiresAt: new Date(now.getTime() + LEASE_LIMIT_MS),
    });
    return workEndsAt;
  }

  public async release(ownerId: string, admissionToken: string): Promise<void> {
    await this.leases.delete({ ownerId, admissionToken });
  }
}
