export type CatalogCommerceSnapshotFailureReason =
  'COURSE_NOT_FOUND' | 'COURSE_NOT_PURCHASABLE' | 'COURSE_RESTRICTED' | 'CATALOG_SNAPSHOT_CORRUPT';

export interface LockCatalogCommerceSnapshotsInput {
  readonly actorId: string;
  readonly courseIds: readonly string[];
}

export interface CatalogCommerceSnapshot {
  readonly courseId: string;
  readonly courseRevisionId: string;
  readonly priceMinorUnits: number;
  readonly currencyCode: string;
}

export interface CatalogSnapshotsSuccess {
  readonly kind: 'SUCCESS';
  readonly snapshots: readonly CatalogCommerceSnapshot[];
}

export interface CatalogSnapshotsFailure {
  readonly kind: 'FAILURE';
  readonly reason: CatalogCommerceSnapshotFailureReason;
  readonly courseId: string;
}

export class CatalogCommerceSnapshotUnavailableError extends Error {
  public readonly code = 'catalog_commerce_snapshot_unavailable';

  public constructor() {
    super('Catalog Commerce snapshot is unavailable.');
    this.name = 'CatalogCommerceSnapshotUnavailableError';
  }
}
