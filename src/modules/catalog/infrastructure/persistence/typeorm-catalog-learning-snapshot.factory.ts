import { EntityManager } from 'typeorm';

import { CatalogLearningScopedPorts } from '../../application/interfaces/catalog-learning-scoped-ports';
import { TypeOrmCatalogLearningSnapshotRepository } from './repositories/typeorm-catalog-learning-snapshot.repository';
import { TypeOrmCatalogRestrictionRepository } from './repositories/typeorm-catalog-restriction.repository';
import { TypeOrmCatalogDirectFreeOfferRepository } from './repositories/typeorm-catalog-direct-free-offer.repository';
import { TypeOrmCatalogLearningCourseLockRepository } from './repositories/typeorm-catalog-learning-course-lock.repository';

export class TypeOrmCatalogLearningSnapshotFactory {
  public static withManager(manager: EntityManager): CatalogLearningScopedPorts {
    const snapshot = new TypeOrmCatalogLearningSnapshotRepository(manager);
    return {
      snapshot,
      snapshotForPage: (keys) => snapshot.forPage(keys),
      listSnapshot: { resolve: (input) => snapshot.resolveList(input) },
      listSnapshotForPage: (keys) => snapshot.forListPage(keys),
      restriction: new TypeOrmCatalogRestrictionRepository(manager),
      directFreeOffer: new TypeOrmCatalogDirectFreeOfferRepository(manager),
      courseLock: new TypeOrmCatalogLearningCourseLockRepository(manager),
    };
  }
}
