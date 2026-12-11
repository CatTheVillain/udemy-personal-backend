import { EntityManager } from 'typeorm';

import { TypeOrmMediaCatalogBindingFactory } from '../../../media/infrastructure/persistence/typeorm-media-catalog-binding.factory';
import type {
  CatalogMediaBindingLockedRevisionBridgePort,
  CreateCatalogMediaBindingLockedRevisionBridgeInput,
  CreateCatalogMediaBindingLockedRevisionBridgeResult,
} from '../../application/interfaces/catalog-media-binding.ports';

/** Adapts the Media owner export inside the originating transaction and exact revision. */
export class CatalogMediaBindingLockedRevisionBridgeProvider implements CatalogMediaBindingLockedRevisionBridgePort {
  public constructor(private readonly manager: EntityManager) {}

  public async createForLockedRevision(
    input: CreateCatalogMediaBindingLockedRevisionBridgeInput,
  ): Promise<CreateCatalogMediaBindingLockedRevisionBridgeResult> {
    return TypeOrmMediaCatalogBindingFactory.createForLockedRevision({
      manager: this.manager,
      courseRevisionId: input.courseRevisionId,
    });
  }
}
