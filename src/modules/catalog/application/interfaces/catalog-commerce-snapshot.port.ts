import {
  CatalogSnapshotsFailure,
  CatalogSnapshotsSuccess,
  LockCatalogCommerceSnapshotsInput,
} from '../contracts/catalog-commerce-snapshot.contracts';

export interface CatalogCommerceSnapshotPort {
  lockPurchasableSnapshots(
    input: LockCatalogCommerceSnapshotsInput,
  ): Promise<CatalogSnapshotsSuccess | CatalogSnapshotsFailure>;
}

export interface CatalogCommerceScopedPorts {
  readonly snapshots: CatalogCommerceSnapshotPort;
}
