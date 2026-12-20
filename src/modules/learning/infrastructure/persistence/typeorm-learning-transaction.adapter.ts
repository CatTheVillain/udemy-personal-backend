import { QueryFailedError, type DataSource, type EntityManager } from 'typeorm';

import { TypeOrmCatalogLearningSnapshotFactory } from '../../../catalog/infrastructure/persistence/typeorm-catalog-learning-snapshot.factory';
import type {
  LearningTransactionPort,
  LearningTransactionScope,
  LearningTransactionWork,
} from '../../application/interfaces/learning-transaction.port';
import { LearningTransactionRetryableError } from '../../application/interfaces/learning-transaction.port';
import { EnrollmentPersistenceMapper } from './mappers/enrollment.persistence-mapper';
import { TypeOrmEnrollmentRepository } from './repositories/typeorm-enrollment.repository';
import { TypeOrmLessonProgressRepository } from './repositories/typeorm-lesson-progress.repository';

/** Supplies narrow Learning and Catalog operations under one manager. */
export class TypeOrmLearningTransactionAdapter implements LearningTransactionPort {
  public constructor(private readonly dataSource: DataSource) {}

  public run<T>(work: LearningTransactionWork<T>): Promise<T> {
    return this.dataSource.transaction((manager: EntityManager) => work(this.scope(manager)));
  }

  public async runRepeatableRead<T>(work: LearningTransactionWork<T>): Promise<T> {
    try {
      return await this.dataSource.transaction('REPEATABLE READ', (manager: EntityManager) =>
        work(this.scope(manager)),
      );
    } catch (error: unknown) {
      if (isSerializationFailure(error)) {
        throw new LearningTransactionRetryableError();
      }
      throw error;
    }
  }

  private scope(manager: EntityManager): LearningTransactionScope {
    return {
      enrollmentRepository: new TypeOrmEnrollmentRepository({
        manager,
        mapper: new EnrollmentPersistenceMapper(),
      }),
      lessonProgressRepository: new TypeOrmLessonProgressRepository(manager),
      catalogScopedPorts: TypeOrmCatalogLearningSnapshotFactory.withManager(manager),
    };
  }
}

function isSerializationFailure(error: unknown): boolean {
  return (
    error instanceof QueryFailedError &&
    typeof error.driverError === 'object' &&
    error.driverError !== null &&
    'code' in error.driverError &&
    error.driverError.code === '40001'
  );
}
