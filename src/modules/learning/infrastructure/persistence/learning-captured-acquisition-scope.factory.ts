import type { EntityManager } from 'typeorm';

import { TypeOrmCatalogLearningSnapshotFactory } from '../../../catalog/infrastructure/persistence/typeorm-catalog-learning-snapshot.factory';
import { CapturedAcquisitionPersistenceUnavailableError } from '../../application/contracts/captured-acquisition.contracts';
import type { LearningCapturedAcquisitionPort } from '../../application/interfaces/learning-captured-acquisition.port';
import { GrantCapturedAcquisition } from '../../application/services/grant-captured-acquisition';
import { EnrollmentPersistenceMapper } from './mappers/enrollment.persistence-mapper';
import { TypeOrmEnrollmentRepository } from './repositories/typeorm-enrollment.repository';

export interface LearningCapturedAcquisitionScopeFactoryInput {
  readonly manager: EntityManager;
}

export interface LearningCapturedAcquisitionScope {
  readonly grantCapturedAcquisition: LearningCapturedAcquisitionPort;
}

export interface LearningCapturedAcquisitionScopeFactoryResult {
  readonly scope: LearningCapturedAcquisitionScope;
}

/** Binds the grant to the caller's active manager and exposes only the grant operation. */
export class LearningCapturedAcquisitionScopeFactory {
  public static withManager(
    input: LearningCapturedAcquisitionScopeFactoryInput,
  ): LearningCapturedAcquisitionScopeFactoryResult {
    const { manager } = input;
    const runner = manager.queryRunner;
    if (runner === undefined || runner.isReleased || !runner.isTransactionActive) {
      throw new CapturedAcquisitionPersistenceUnavailableError();
    }
    const enrollmentRepository = new TypeOrmEnrollmentRepository({
      manager,
      mapper: new EnrollmentPersistenceMapper(),
    });
    const { courseLock } = TypeOrmCatalogLearningSnapshotFactory.withManager(manager);
    const grant = new GrantCapturedAcquisition({ enrollmentRepository, courseLock });
    return {
      scope: {
        grantCapturedAcquisition: {
          grantCapturedAcquisition: (command) => grant.grantCapturedAcquisition(command),
        },
      },
    };
  }
}
