import { randomUUID } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import type { Nullable } from '#shared/types/absence.types';
import type {
  CreateDirectFreeEnrollmentInput,
  DirectFreeEdition,
  DirectFreeEnrollmentLookup,
  DirectFreeEnrollmentTarget,
} from '../../../application/contracts/direct-free-acquisition.contracts';
import type { DirectFreeEnrollmentRepository } from '../../../application/interfaces/direct-free-acquisition-transaction.port';
import { EnrollmentEntity } from '../entities/enrollment.entity';
import { EnrollmentPersistenceMapper } from '../mappers/enrollment.persistence-mapper';

export class TypeOrmDirectFreeEnrollmentRepository implements DirectFreeEnrollmentRepository {
  private readonly mapper = new EnrollmentPersistenceMapper();

  public constructor(private readonly manager: EntityManager) {}

  public async lockTarget(
    lookup: DirectFreeEnrollmentLookup,
  ): Promise<Nullable<DirectFreeEnrollmentTarget>> {
    const row = await this.manager.getRepository(EnrollmentEntity).findOne({
      where: { learnerId: lookup.learnerId, enrollmentId: lookup.enrollmentId },
      lock: { mode: 'pessimistic_write' },
    });
    return row === null ? null : this.mapper.toDirectFreeTarget(row);
  }

  public async lockActiveForEdition(
    edition: DirectFreeEdition,
  ): Promise<Nullable<DirectFreeEnrollmentTarget>> {
    const row = await this.manager
      .getRepository(EnrollmentEntity)
      .createQueryBuilder('enrollment')
      .where({ ...edition, status: 'ACTIVE' })
      .orderBy('enrollment.direct_free_origin_key IS NULL', 'ASC')
      .addOrderBy('enrollment.enrollment_id', 'ASC')
      .limit(1)
      .setLock('pessimistic_write')
      .getOne();
    // READ COMMITTED rechecks the ACTIVE predicate if a paid revoke won the row lock.
    return row === null ? null : this.mapper.toDirectFreeTarget(row);
  }

  public async createActive(
    input: CreateDirectFreeEnrollmentInput,
  ): Promise<DirectFreeEnrollmentTarget> {
    const row = this.mapper.toDirectFreeRow(input);
    row.enrollmentId = randomUUID();
    row.acquisitionId = randomUUID();
    await this.manager.getRepository(EnrollmentEntity).insert(row);
    return this.mapper.toDirectFreeTarget(row);
  }
}
