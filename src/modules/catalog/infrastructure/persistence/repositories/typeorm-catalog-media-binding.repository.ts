import { EntityManager, Repository } from 'typeorm';

import type { CatalogMediaBindingKey } from '../../../application/contracts/catalog-media-binding.contracts';
import type { Nullable } from '#shared/types/absence.types';
import { CatalogMediaBindingEntity } from '../entities/catalog-media-binding.entity';
import { catalogPostgresSchema } from './catalog-postgres-schema';

// Preserve a complete logical seal without exceeding the number of SQL bind parameters.
const BINDING_INSERT_CHUNK_SIZE = 1000;

/** Accesses only exact immutable Catalog binding rows using the supplied manager. */
export class TypeOrmCatalogMediaBindingRepository {
  private readonly rows: Repository<CatalogMediaBindingEntity>;

  public constructor(private readonly manager: EntityManager) {
    this.rows = manager.getRepository(CatalogMediaBindingEntity);
  }

  public findBinding(key: CatalogMediaBindingKey): Promise<Nullable<CatalogMediaBindingEntity>> {
    return this.rows.findOne({
      where: { catalogSnapshotId: key.catalogSnapshotId, stableLessonId: key.stableLessonId },
    });
  }

  public findBindings(catalogSnapshotId: string): Promise<readonly CatalogMediaBindingEntity[]> {
    return this.rows.find({
      where: { catalogSnapshotId },
      order: { stableLessonId: 'ASC' },
    });
  }

  public lockBindings(catalogSnapshotId: string): Promise<readonly CatalogMediaBindingEntity[]> {
    return this.rows
      .createQueryBuilder('binding')
      .where('binding.catalogSnapshotId = :id', { id: catalogSnapshotId })
      .orderBy('binding.stableLessonId', 'ASC')
      .setLock('pessimistic_write')
      .getMany();
  }

  public async insertBindings(rows: readonly CatalogMediaBindingEntity[]): Promise<void> {
    if (rows.length === 0) return;
    const schema = catalogPostgresSchema(this.manager);
    // The caller may have made all constraints immediate. Bindings still precede the seal.
    await this.manager.query(`SET CONSTRAINTS ${schema}."fk_catalog_media_binding_seal" DEFERRED`);

    for (let start = 0; start < rows.length; start += BINDING_INSERT_CHUNK_SIZE) {
      await this.rows.insert(rows.slice(start, start + BINDING_INSERT_CHUNK_SIZE));
    }
  }
}
