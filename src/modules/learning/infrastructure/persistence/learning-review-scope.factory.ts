import type { EntityManager } from 'typeorm';

import { TypeOrmCatalogLearningSnapshotFactory } from '../../../catalog/infrastructure/persistence/typeorm-catalog-learning-snapshot.factory';
import { LearnerReviewUnavailableError } from '../../application/contracts/learner-review.contracts';
import type { LearnerReviewTransactionPort } from '../../application/interfaces/learner-review-transaction.port';
import { LearnerReviewService } from '../../application/services/learner-review.service';
import { EnrollmentPersistenceMapper } from './mappers/enrollment.persistence-mapper';
import { LearnerReviewPersistenceMapper } from './mappers/learner-review.persistence-mapper';
import { TypeOrmEnrollmentRepository } from './repositories/typeorm-enrollment.repository';
import { TypeOrmLearnerReviewRepository } from './repositories/typeorm-learner-review.repository';

export interface LearningReviewScopeFactoryInput {
  readonly manager: EntityManager;
}

/** Binds review authorization and the own-row repository to the caller's active manager. */
export class LearningReviewScopeFactory {
  public static withManager({
    manager,
  }: LearningReviewScopeFactoryInput): LearnerReviewTransactionPort {
    const runner = manager.queryRunner;
    if (runner === undefined || runner.isReleased || !runner.isTransactionActive) {
      throw new LearnerReviewUnavailableError();
    }

    const { courseLock, snapshot } = TypeOrmCatalogLearningSnapshotFactory.withManager(manager);
    return new LearnerReviewService({
      authorization: {
        courseLock,
        snapshot,
        enrollmentRepository: new TypeOrmEnrollmentRepository({
          manager,
          mapper: new EnrollmentPersistenceMapper(),
        }),
      },
      reviews: new TypeOrmLearnerReviewRepository({
        manager,
        mapper: new LearnerReviewPersistenceMapper(),
      }),
    });
  }
}
