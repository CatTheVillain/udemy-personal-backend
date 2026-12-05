import { EntityManager } from 'typeorm';

import { CatalogLearningScopedPorts } from '../../application/interfaces/catalog-learning-scoped-ports';
import { TypeOrmCatalogLearningSnapshotRepository } from './repositories/typeorm-catalog-learning-snapshot.repository';
import { TypeOrmCatalogRestrictionRepository } from './repositories/typeorm-catalog-restriction.repository';

export class TypeOrmCatalogLearningSnapshotFactory {
  public static withManager(manager: EntityManager): CatalogLearningScopedPorts {
    return {
      snapshot: new TypeOrmCatalogLearningSnapshotRepository(manager),
      restriction: new TypeOrmCatalogRestrictionRepository(manager),
    };
  }
}
