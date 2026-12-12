import type { EntityManager } from 'typeorm';

import { TypeOrmCatalogMediaBindingFactory } from '../../../catalog/infrastructure/persistence/typeorm-catalog-media-binding.factory';
import type { LearningCatalogMediaReadAdapter } from '../../application/contracts/learning-media-access.contracts';

export interface CreateLearningCatalogMediaReadProviderInput {
  readonly manager: EntityManager;
}

export type CreateLearningCatalogMediaReadProviderResult =
  | { readonly kind: 'CONSTRUCTED'; readonly read: LearningCatalogMediaReadAdapter }
  | { readonly kind: 'DEPENDENCY_BLOCKED' }
  | { readonly kind: 'UNAVAILABLE' };

/** Builds a manager-bound read facade; authorization must precede invoking the Catalog export. */
export class LearningCatalogMediaReadProvider {
  public async createForManager(
    input: CreateLearningCatalogMediaReadProviderInput,
  ): Promise<CreateLearningCatalogMediaReadProviderResult> {
    const runner = input.manager.queryRunner;
    if (runner === undefined || runner.isReleased || !runner.isTransactionActive) {
      return { kind: 'UNAVAILABLE' };
    }
    return {
      kind: 'CONSTRUCTED',
      read: {
        resolveExact: async (key) => {
          const { readPort } = await TypeOrmCatalogMediaBindingFactory.createMediaReadExport({
            manager: input.manager,
          });
          return readPort.resolve(key);
        },
      },
    };
  }
}
