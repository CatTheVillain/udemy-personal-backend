import { CatalogLearningSnapshotPort } from './catalog-learning-snapshot.port';
import { CatalogRestrictionPort } from './catalog-restriction.port';

export interface CatalogLearningScopedPorts {
  readonly snapshot: CatalogLearningSnapshotPort;
  readonly restriction: CatalogRestrictionPort;
}
