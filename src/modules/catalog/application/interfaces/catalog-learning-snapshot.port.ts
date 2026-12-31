import {
  CatalogLearningListSnapshot,
  CatalogLearningSnapshot,
  ResolveCatalogLearningSnapshotInput,
} from '../contracts/catalog-learning-snapshot.contracts';
import { Nullable } from '#shared/types/absence.types';

export interface CatalogLearningSnapshotPort {
  /** Exposes locked Catalog facts only. Learning owns enrollment and purchaser projection. */
  resolve(input: ResolveCatalogLearningSnapshotInput): Promise<Nullable<CatalogLearningSnapshot>>;
}

export interface CatalogLearningListSnapshotPort {
  /** Exposes locked revision binding, restriction and stable membership for My Learning lists. */
  resolve(
    input: ResolveCatalogLearningSnapshotInput,
  ): Promise<Nullable<CatalogLearningListSnapshot>>;
}
