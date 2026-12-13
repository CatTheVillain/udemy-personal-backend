import { QueryFailedError, type DataSource } from 'typeorm';

import { TypeOrmCatalogLearningSnapshotFactory } from '../../../catalog/infrastructure/persistence/typeorm-catalog-learning-snapshot.factory';
import { TypeOrmCatalogMediaBindingFactory } from '../../../catalog/infrastructure/persistence/typeorm-catalog-media-binding.factory';
import {
  DirectFreeAcquisitionUnavailableError,
  type AcquireDirectFreeCourseResult,
} from '../../application/contracts/direct-free-acquisition.contracts';
import type {
  DirectFreeAcquisitionTransactionPort,
  DirectFreeAcquisitionWork,
} from '../../application/interfaces/direct-free-acquisition-transaction.port';
import { TypeOrmDirectFreeAcquisitionRequestRepository } from './repositories/typeorm-direct-free-acquisition-request.repository';
import { TypeOrmDirectFreeEnrollmentRepository } from './repositories/typeorm-direct-free-enrollment.repository';

const DIRECT_FREE_FOREIGN_KEYS = new Set([
  'fk_learning_df_request_exact_target',
  'fk_learning_df_request_created_origin',
  'fk_learning_enrollment_df_created_request',
]);

export class TypeOrmDirectFreeAcquisitionTransactionAdapter implements DirectFreeAcquisitionTransactionPort {
  public constructor(private readonly dataSource: DataSource) {}

  public async run(work: DirectFreeAcquisitionWork): Promise<AcquireDirectFreeCourseResult> {
    try {
      return await this.dataSource.transaction('READ COMMITTED', async (manager) => {
        await manager.query("SET LOCAL lock_timeout = '3s'");
        return work({
          requests: new TypeOrmDirectFreeAcquisitionRequestRepository(manager),
          enrollments: new TypeOrmDirectFreeEnrollmentRepository(manager),
          directFreeOffer: {
            resolve: (input) =>
              TypeOrmCatalogLearningSnapshotFactory.withManager(manager).directFreeOffer.resolve(
                input,
              ),
          },
          catalogMediaBinding: {
            sealForAcquisition: (input) =>
              TypeOrmCatalogMediaBindingFactory.withManager(manager).sealService.sealForAcquisition(
                input,
              ),
          },
        });
      });
    } catch (error: unknown) {
      // The callback and COMMIT share this rollback boundary.
      if (isDirectFreePersistenceUnavailable(error)) {
        throw new DirectFreeAcquisitionUnavailableError();
      }
      throw error;
    }
  }
}

function isDirectFreePersistenceUnavailable(error: unknown): boolean {
  if (!(error instanceof QueryFailedError)) return false;
  const driver: unknown = error.driverError;
  if (typeof driver !== 'object' || driver === null || !('code' in driver)) return false;
  return (
    driver.code === '55P03' ||
    (driver.code === '23503' &&
      'constraint' in driver &&
      typeof driver.constraint === 'string' &&
      DIRECT_FREE_FOREIGN_KEYS.has(driver.constraint))
  );
}
