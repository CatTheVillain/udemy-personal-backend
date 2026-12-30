import type { CatalogLearningAcquiredRevisionKey } from '../contracts/catalog-learning-snapshot.contracts';
import { CatalogLearningSnapshotPort } from './catalog-learning-snapshot.port';
import { CatalogRestrictionPort } from './catalog-restriction.port';
import { CatalogDirectFreeOfferPort } from './catalog-direct-free-offer.port';
import { CatalogLearningCourseLockPort } from './catalog-learning-course-lock.port';

export interface CatalogLearningScopedPorts {
  readonly snapshot: CatalogLearningSnapshotPort;
  /** Binds lazy positive proof to one selected page in this transaction attempt. */
  snapshotForPage(keys: readonly CatalogLearningAcquiredRevisionKey[]): CatalogLearningSnapshotPort;
  readonly restriction: CatalogRestrictionPort;
  readonly directFreeOffer: CatalogDirectFreeOfferPort;
  readonly courseLock: CatalogLearningCourseLockPort;
}
