import { EntityManager, Repository } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import { CatalogMediaBindingSealEntity } from '../entities/catalog-media-binding-seal.entity';

/** Locks and appends the complete-set marker for one exact Catalog revision. */
export class TypeOrmCatalogMediaBindingSealRepository {
  private readonly rows: Repository<CatalogMediaBindingSealEntity>;

  public constructor(manager: EntityManager) {
    this.rows = manager.getRepository(CatalogMediaBindingSealEntity);
  }

  public lockSeal(catalogSnapshotId: string): Promise<Nullable<CatalogMediaBindingSealEntity>> {
    return this.rows.findOne({
      where: { catalogSnapshotId },
      lock: { mode: 'pessimistic_write' },
    });
  }

  public findSeal(catalogSnapshotId: string): Promise<Nullable<CatalogMediaBindingSealEntity>> {
    return this.rows.findOne({ where: { catalogSnapshotId } });
  }

  public async insertSeal(row: CatalogMediaBindingSealEntity): Promise<void> {
    await this.rows.insert(row);
  }
}
