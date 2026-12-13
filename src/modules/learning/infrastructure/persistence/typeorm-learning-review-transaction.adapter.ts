import type { DataSource } from 'typeorm';

import type {
  GetOwnLearnerReviewInput,
  GetOwnLearnerReviewResult,
  UpsertLearnerReviewInput,
  UpsertLearnerReviewResult,
} from '../../application/contracts/learner-review.contracts';
import type { LearnerReviewTransactionPort } from '../../application/interfaces/learner-review-transaction.port';
import { LearningReviewScopeFactory } from './learning-review-scope.factory';

export class TypeOrmLearningReviewTransactionAdapter implements LearnerReviewTransactionPort {
  public constructor(private readonly dataSource: DataSource) {}

  public getOwn(input: GetOwnLearnerReviewInput): Promise<GetOwnLearnerReviewResult> {
    return this.run((scope) => scope.getOwn(input));
  }

  public upsert(input: UpsertLearnerReviewInput): Promise<UpsertLearnerReviewResult> {
    return this.run((scope) => scope.upsert(input));
  }

  private run<Result>(
    operation: (scope: LearnerReviewTransactionPort) => Promise<Result>,
  ): Promise<Result> {
    // The locked Enrollment reread must observe a revoke that committed while we waited.
    return this.dataSource.transaction('READ COMMITTED', async (manager) => {
      // Abort a stalled lock wait so rollback releases any locks already acquired.
      await manager.query("SET LOCAL lock_timeout = '3s'");
      return operation(LearningReviewScopeFactory.withManager({ manager }));
    });
  }
}
