import { DataSource, EntityManager } from 'typeorm';

import {
  CatalogTransactionPort,
  CatalogTransactionScope,
  CatalogTransactionWork,
} from '../../application/interfaces/catalog.ports';
import {
  TypeOrmCatalogAuthoringRepository,
  TypeOrmCatalogPublicVisibilityRepository,
} from './repositories/typeorm-catalog-authoring.repository';
import { TypeOrmInstructorAuthorizationAdapter } from './repositories/typeorm-instructor-authorization.adapter';
import { TypeOrmContentModeratorAuthorizationAdapter } from './repositories/typeorm-content-moderator-authorization.adapter';

export class TypeOrmCatalogTransactionAdapter implements CatalogTransactionPort {
  public constructor(private readonly dataSource: DataSource) {}

  public async run<Result>(work: CatalogTransactionWork<Result>): Promise<Result> {
    return this.dataSource.transaction(async (entityManager) =>
      work.execute(new TypeOrmCatalogTransactionScope(entityManager)),
    );
  }
}

class TypeOrmCatalogTransactionScope implements CatalogTransactionScope {
  public readonly instructorAuthorization: TypeOrmInstructorAuthorizationAdapter;
  public readonly contentModeratorAuthorization: TypeOrmContentModeratorAuthorizationAdapter;
  public readonly authoring: TypeOrmCatalogAuthoringRepository;
  public readonly publicVisibility: TypeOrmCatalogPublicVisibilityRepository;

  public constructor(entityManager: EntityManager) {
    this.instructorAuthorization = new TypeOrmInstructorAuthorizationAdapter(entityManager);
    this.contentModeratorAuthorization = new TypeOrmContentModeratorAuthorizationAdapter(
      entityManager,
    );
    this.authoring = new TypeOrmCatalogAuthoringRepository(entityManager);
    this.publicVisibility = new TypeOrmCatalogPublicVisibilityRepository(entityManager);
  }
}
