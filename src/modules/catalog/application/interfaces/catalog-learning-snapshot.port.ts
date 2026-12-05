import {
  CatalogLearningSnapshot,
  ResolveCatalogLearningSnapshotInput,
} from '../contracts/catalog-learning-snapshot.contracts';
import { Nullable } from '#shared/types/absence.types';

export interface CatalogLearningSnapshotPort {
  /** Exposes locked Catalog facts only. Learning owns enrollment and purchaser projection. */
  resolve(input: ResolveCatalogLearningSnapshotInput): Promise<Nullable<CatalogLearningSnapshot>>;
}
