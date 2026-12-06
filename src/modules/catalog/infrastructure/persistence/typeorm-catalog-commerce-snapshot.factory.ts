import { EntityManager } from 'typeorm';

import { CatalogCommerceScopedPorts } from '../../application/interfaces/catalog-commerce-snapshot.port';
import { CatalogCommerceHistoricalOrderSnapshotReadModelMapper } from './mappers/catalog-commerce-historical-order-snapshot-read-model.mapper';
import { TypeOrmCatalogCommerceHistoricalOrderSnapshotsPort } from './ports/typeorm-catalog-commerce-historical-order-snapshots.port';
import { TypeOrmCatalogCommerceHistoricalOrderSnapshotRepository } from './repositories/typeorm-catalog-commerce-historical-order-snapshot.repository';
import { TypeOrmCatalogCommerceSnapshotRepository } from './repositories/typeorm-catalog-commerce-snapshot.repository';

export class TypeOrmCatalogCommerceSnapshotFactory {
  public static withManager(manager: EntityManager): CatalogCommerceScopedPorts {
    const historicalOrderSnapshots = new TypeOrmCatalogCommerceHistoricalOrderSnapshotsPort(
      new TypeOrmCatalogCommerceHistoricalOrderSnapshotRepository(manager),
      new CatalogCommerceHistoricalOrderSnapshotReadModelMapper(),
    );
    return {
      snapshots: new TypeOrmCatalogCommerceSnapshotRepository(manager),
      historicalOrderSnapshots,
    };
  }
}
