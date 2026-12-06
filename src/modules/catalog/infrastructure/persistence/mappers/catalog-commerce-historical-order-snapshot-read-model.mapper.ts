import {
  CatalogHistoricalOrderSnapshotInvariantError,
  LockedCatalogCommerceOrderSnapshot,
} from '../../../application/contracts/catalog-commerce-snapshot.contracts';
import {
  CatalogCommerceHistoricalOrderSnapshotRecord,
  MapCatalogCommerceHistoricalOrderSnapshotInput,
} from '../read-models/catalog-commerce-historical-order-snapshot-read-model';
import { isUuid } from '#shared/validation/uuid.validation';

/** Maps only coherent locked historical revision facts to Commerce identities. */
export class CatalogCommerceHistoricalOrderSnapshotReadModelMapper {
  public map(
    input: MapCatalogCommerceHistoricalOrderSnapshotInput,
  ): LockedCatalogCommerceOrderSnapshot {
    const record = input.record;
    if (!hasHistoricalOrderSnapshotIdentity(record))
      throw new CatalogHistoricalOrderSnapshotInvariantError();

    return {
      courseId: record.lockedCourseId,
      courseRevisionId: record.lockedCourseRevisionId,
    };
  }
}

function hasHistoricalOrderSnapshotIdentity(
  record: CatalogCommerceHistoricalOrderSnapshotRecord,
): record is ValidCatalogCommerceHistoricalOrderSnapshotRecord {
  return (
    isUuid(record.requestedCourseId) &&
    isUuid(record.requestedCourseRevisionId) &&
    isUuid(record.lockedCourseId) &&
    isUuid(record.lockedCourseRevisionId) &&
    isUuid(record.publicationHistoryCourseId) &&
    isUuid(record.publicationHistoryRevisionId) &&
    record.requestedCourseId === record.lockedCourseId &&
    record.requestedCourseId === record.publicationHistoryCourseId &&
    record.requestedCourseRevisionId === record.lockedCourseRevisionId &&
    record.requestedCourseRevisionId === record.publicationHistoryRevisionId &&
    record.lifecycleState === 'ACCEPTED'
  );
}

interface ValidCatalogCommerceHistoricalOrderSnapshotRecord extends CatalogCommerceHistoricalOrderSnapshotRecord {
  readonly lockedCourseId: string;
  readonly lockedCourseRevisionId: string;
}
