import type { CatalogLearningScopedPorts } from '../../../catalog/application/interfaces/catalog-learning-scoped-ports';
import type { EnrollmentRepository } from './enrollment.repository';
import type { LessonProgressRepository } from './lesson-progress.repository';

export interface LearningTransactionScope {
  readonly enrollmentRepository: EnrollmentRepository;
  readonly lessonProgressRepository: LessonProgressRepository;
  readonly catalogScopedPorts: CatalogLearningScopedPorts;
}

export type LearningTransactionWork<T> = (scope: LearningTransactionScope) => Promise<T>;

/** Signals that PostgreSQL invalidated a repeatable-read observation before commit. */
export class LearningTransactionRetryableError extends Error {
  public constructor() {
    super('Learning read transaction must be retried.');
    this.name = 'LearningTransactionRetryableError';
  }
}

/** All supplied repositories and Catalog ports participate in one transaction. */
export interface LearningTransactionPort {
  run<T>(work: LearningTransactionWork<T>): Promise<T>;
  runRepeatableRead<T>(work: LearningTransactionWork<T>): Promise<T>;
}
