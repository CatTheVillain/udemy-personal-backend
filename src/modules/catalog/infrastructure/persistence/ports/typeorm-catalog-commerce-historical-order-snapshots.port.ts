import {
  CatalogHistoricalOrderSnapshotInvariantError,
  CatalogHistoricalOrderSnapshotUnavailableError,
  CatalogHistoricalOrderSnapshotsLocked,
  LockCatalogCommerceHistoricalOrderSnapshotsInput,
} from '../../../application/contracts/catalog-commerce-snapshot.contracts';
import { CatalogCommerceHistoricalOrderSnapshotsPort } from '../../../application/interfaces/catalog-commerce-snapshot.port';
import { CatalogCommerceHistoricalOrderSnapshotReadModelMapper } from '../mappers/catalog-commerce-historical-order-snapshot-read-model.mapper';
import { TypeOrmCatalogCommerceHistoricalOrderSnapshotRepository } from '../repositories/typeorm-catalog-commerce-historical-order-snapshot.repository';

/** Binds the caller's manager-scoped historical lock repository to Catalog's identity mapper. */
export class TypeOrmCatalogCommerceHistoricalOrderSnapshotsPort implements CatalogCommerceHistoricalOrderSnapshotsPort {
  public constructor(
    private readonly repository: TypeOrmCatalogCommerceHistoricalOrderSnapshotRepository,
    private readonly mapper: CatalogCommerceHistoricalOrderSnapshotReadModelMapper,
  ) {}

  public async lockImmutableOrderSnapshots(
    input: LockCatalogCommerceHistoricalOrderSnapshotsInput,
  ): Promise<CatalogHistoricalOrderSnapshotsLocked> {
    try {
      const records = await this.repository.lockImmutableOrderSnapshots(input);
      return {
        kind: 'LOCKED',
        snapshots: records.map((record) => this.mapper.map({ record })),
      };
    } catch (error: unknown) {
      if (error instanceof CatalogHistoricalOrderSnapshotInvariantError) throw error;
      if (error instanceof CatalogHistoricalOrderSnapshotUnavailableError) throw error;
      throw new CatalogHistoricalOrderSnapshotUnavailableError();
    }
  }
}
