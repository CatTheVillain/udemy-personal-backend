import type { DataSource, EntityManager } from 'typeorm';

import { TypeOrmCatalogLearningSnapshotFactory } from '../../../catalog/infrastructure/persistence/typeorm-catalog-learning-snapshot.factory';
import type {
  LearningTransactionPort,
  LearningTransactionWork,
} from '../../application/interfaces/learning-transaction.port';
import { EnrollmentPersistenceMapper } from './mappers/enrollment.persistence-mapper';
import { TypeOrmEnrollmentRepository } from './repositories/typeorm-enrollment.repository';
import { TypeOrmLessonProgressRepository } from './repositories/typeorm-lesson-progress.repository';

/** Supplies narrow Learning and Catalog operations under one manager. */
export class TypeOrmLearningTransactionAdapter implements LearningTransactionPort {
  public constructor(private readonly dataSource: DataSource) {}

  public run<T>(work: LearningTransactionWork<T>): Promise<T> {
    return this.dataSource.transaction((manager: EntityManager) =>
      work({
        enrollmentRepository: new TypeOrmEnrollmentRepository({
          manager,
          mapper: new EnrollmentPersistenceMapper(),
        }),
        lessonProgressRepository: new TypeOrmLessonProgressRepository(manager),
        catalogScopedPorts: TypeOrmCatalogLearningSnapshotFactory.withManager(manager),
      }),
    );
  }
}
