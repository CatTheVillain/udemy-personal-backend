import { EntityManager } from 'typeorm';

import {
  CatalogRestriction,
  ResolveCatalogRestrictionInput,
} from '../../../application/contracts/catalog-restriction.contracts';
import { CatalogRestrictionPort } from '../../../application/interfaces/catalog-restriction.port';
import { CatalogLearningVisibilityReader } from './catalog-learning-visibility.reader';

export class TypeOrmCatalogRestrictionRepository implements CatalogRestrictionPort {
  public constructor(private readonly entityManager: EntityManager) {}

  public async resolve(input: ResolveCatalogRestrictionInput): Promise<CatalogRestriction> {
    void input.actorId;
    const visibility = await new CatalogLearningVisibilityReader(this.entityManager).resolveList(
      input.courseId,
    );
    if (visibility === null || visibility.restriction === null)
      return { restricted: true, publicReason: null };
    return { restricted: visibility.restriction.scope !== 'NONE', publicReason: null };
  }
}
