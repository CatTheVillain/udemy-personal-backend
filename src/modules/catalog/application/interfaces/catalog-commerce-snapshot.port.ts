import {
  CatalogHistoricalOrderSnapshotsLocked,
  CatalogSnapshotsFailure,
  CatalogSnapshotsSuccess,
  LockCatalogCommerceHistoricalOrderSnapshotsInput,
  LockCatalogCommerceSnapshotsInput,
} from '../contracts/catalog-commerce-snapshot.contracts';

export interface CatalogCommerceSnapshotPort {
  lockPurchasableSnapshots(
    input: LockCatalogCommerceSnapshotsInput,
  ): Promise<CatalogSnapshotsSuccess | CatalogSnapshotsFailure>;
}

export interface CatalogCommerceHistoricalOrderSnapshotsPort {
  lockImmutableOrderSnapshots(
    input: LockCatalogCommerceHistoricalOrderSnapshotsInput,
  ): Promise<CatalogHistoricalOrderSnapshotsLocked>;
}

export interface CatalogCommerceScopedPorts {
  readonly snapshots: CatalogCommerceSnapshotPort;
  readonly historicalOrderSnapshots: CatalogCommerceHistoricalOrderSnapshotsPort;
}
