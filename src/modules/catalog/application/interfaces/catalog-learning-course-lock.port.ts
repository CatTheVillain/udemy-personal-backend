import {
  CatalogLearningCourseLockInput,
  CatalogLearningCourseLockResult,
} from '../contracts/catalog-learning-course-lock.contracts';

/** Locks an extant Catalog Course for the caller's transaction. */
export interface CatalogLearningCourseLockPort {
  lock(input: CatalogLearningCourseLockInput): Promise<CatalogLearningCourseLockResult>;
}
