import { EntityManager } from 'typeorm';

import { CatalogCommerceScopedPorts } from '../../application/interfaces/catalog-commerce-snapshot.port';
import { TypeOrmCatalogCommerceSnapshotRepository } from './repositories/typeorm-catalog-commerce-snapshot.repository';

export class TypeOrmCatalogCommerceSnapshotFactory {
  public static withManager(manager: EntityManager): CatalogCommerceScopedPorts {
    return { snapshots: new TypeOrmCatalogCommerceSnapshotRepository(manager) };
  }
}
