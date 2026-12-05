import { CatalogLearningSnapshotPort } from './catalog-learning-snapshot.port';
import { CatalogRestrictionPort } from './catalog-restriction.port';
import { CatalogDirectFreeOfferPort } from './catalog-direct-free-offer.port';

export interface CatalogLearningScopedPorts {
  readonly snapshot: CatalogLearningSnapshotPort;
  readonly restriction: CatalogRestrictionPort;
  readonly directFreeOffer: CatalogDirectFreeOfferPort;
}
