import { EntityManager } from 'typeorm';

import { CatalogLearningScopedPorts } from '../../application/interfaces/catalog-learning-scoped-ports';
import { TypeOrmCatalogLearningSnapshotRepository } from './repositories/typeorm-catalog-learning-snapshot.repository';
import { TypeOrmCatalogRestrictionRepository } from './repositories/typeorm-catalog-restriction.repository';
import { TypeOrmCatalogDirectFreeOfferRepository } from './repositories/typeorm-catalog-direct-free-offer.repository';
import { TypeOrmCatalogLearningCourseLockRepository } from './repositories/typeorm-catalog-learning-course-lock.repository';

export class TypeOrmCatalogLearningSnapshotFactory {
  public static withManager(manager: EntityManager): CatalogLearningScopedPorts {
    return {
      snapshot: new TypeOrmCatalogLearningSnapshotRepository(manager),
      restriction: new TypeOrmCatalogRestrictionRepository(manager),
      directFreeOffer: new TypeOrmCatalogDirectFreeOfferRepository(manager),
      courseLock: new TypeOrmCatalogLearningCourseLockRepository(manager),
    };
  }
}
