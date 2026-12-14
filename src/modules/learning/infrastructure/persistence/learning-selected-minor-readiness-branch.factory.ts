import type { EntityManager } from 'typeorm';

import { TypeOrmCatalogSelectedMinorReadinessFactory } from '../../../catalog/infrastructure/persistence/typeorm-catalog-selected-minor-readiness.factory';
import type { LearningSelectedMinorReadinessBranch } from '../../application/contracts/learning-media-access.contracts';

export interface CreateLearningSelectedMinorReadinessBranchInput {
  readonly manager: EntityManager;
}

export interface CreateLearningSelectedMinorReadinessBranchResult {
  readonly branch: LearningSelectedMinorReadinessBranch;
}

/** Binds the Catalog supplier only after Learning authorizes the selected MINOR. */
export class LearningSelectedMinorReadinessBranchFactory {
  public createForManager(
    input: CreateLearningSelectedMinorReadinessBranchInput,
  ): CreateLearningSelectedMinorReadinessBranchResult {
    const manager = input.manager;
    return {
      branch: {
        resolve: (request) =>
          TypeOrmCatalogSelectedMinorReadinessFactory.withManager(manager).resolve(request),
      },
    };
  }
}
