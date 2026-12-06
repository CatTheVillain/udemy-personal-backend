export interface CatalogCommerceHistoricalOrderSnapshotRecord {
  readonly requestedCourseId: unknown;
  readonly requestedCourseRevisionId: unknown;
  readonly lockedCourseId: unknown;
  readonly lockedCourseRevisionId: unknown;
  readonly lifecycleState: unknown;
  readonly publicationHistoryCourseId: unknown;
  readonly publicationHistoryRevisionId: unknown;
}

export interface MapCatalogCommerceHistoricalOrderSnapshotInput {
  readonly record: CatalogCommerceHistoricalOrderSnapshotRecord;
}
