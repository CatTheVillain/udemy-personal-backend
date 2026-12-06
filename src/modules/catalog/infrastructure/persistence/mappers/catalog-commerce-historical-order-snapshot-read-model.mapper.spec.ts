import { CatalogHistoricalOrderSnapshotInvariantError } from '../../../application/contracts/catalog-commerce-snapshot.contracts';
import { CatalogCommerceHistoricalOrderSnapshotRecord } from '../read-models/catalog-commerce-historical-order-snapshot-read-model';
import { CatalogCommerceHistoricalOrderSnapshotReadModelMapper } from './catalog-commerce-historical-order-snapshot-read-model.mapper';

const courseId = '11111111-1111-4111-8111-111111111111';
const revisionId = '22222222-2222-4222-8222-222222222222';

describe('CatalogCommerceHistoricalOrderSnapshotReadModelMapper', () => {
  it('exposes only a coherent locked historical identity', () => {
    expect(mapper().map({ record: validRecord() })).toEqual({
      courseId,
      courseRevisionId: revisionId,
    });
  });

  it.each<CatalogCommerceHistoricalOrderSnapshotRecord>([
    { ...validRecord(), lifecycleState: 'DRAFT' },
    { ...validRecord(), lockedCourseId: '33333333-3333-4333-8333-333333333333' },
    { ...validRecord(), publicationHistoryRevisionId: '44444444-4444-4444-8444-444444444444' },
  ])('rejects an incoherent historical fact set', (record) => {
    expect(() => mapper().map({ record })).toThrow(CatalogHistoricalOrderSnapshotInvariantError);
  });
});

function validRecord(): CatalogCommerceHistoricalOrderSnapshotRecord {
  return {
    requestedCourseId: courseId,
    requestedCourseRevisionId: revisionId,
    lockedCourseId: courseId,
    lockedCourseRevisionId: revisionId,
    lifecycleState: 'ACCEPTED',
    publicationHistoryCourseId: courseId,
    publicationHistoryRevisionId: revisionId,
  };
}

function mapper(): CatalogCommerceHistoricalOrderSnapshotReadModelMapper {
  return new CatalogCommerceHistoricalOrderSnapshotReadModelMapper();
}
