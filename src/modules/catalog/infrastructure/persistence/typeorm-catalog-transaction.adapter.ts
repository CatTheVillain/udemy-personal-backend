import { DataSource, EntityManager } from 'typeorm';

import {
  CatalogTransactionPort,
  CatalogTransactionScope,
  CatalogTransactionWork,
  CatalogReadInstructorAuthorizationPort,
  CatalogReadTransactionScope,
  CatalogReadTransactionWork,
} from '../../application/interfaces/catalog.ports';
import {
  TypeOrmCatalogAuthoringRepository,
  TypeOrmCatalogPublicVisibilityRepository,
} from './repositories/typeorm-catalog-authoring.repository';
import { TypeOrmInstructorAuthorizationAdapter } from './repositories/typeorm-instructor-authorization.adapter';
import { TypeOrmContentModeratorAuthorizationAdapter } from './repositories/typeorm-content-moderator-authorization.adapter';
import { TypeOrmAuthorCatalogRepository } from './repositories/typeorm-author-catalog.repository';
import { TypeOrmAccessCapabilityRepository } from '../../../identity/infrastructure/persistence/repositories/typeorm-access-capability.repository';
import { UserEntity } from '../../../identity/infrastructure/persistence/entities/user.entity';
import { IdentityAccessFactsUnavailableFailure } from '../../../identity/application/authentication/contracts/identity-authentication.contracts';

export class TypeOrmCatalogTransactionAdapter implements CatalogTransactionPort {
  public constructor(private readonly dataSource: DataSource) {}

  public async run<Result>(work: CatalogTransactionWork<Result>): Promise<Result> {
    return this.dataSource.transaction(async (entityManager) =>
      work.execute(new TypeOrmCatalogTransactionScope(entityManager)),
    );
  }

  public async runRead<Result>(work: CatalogReadTransactionWork<Result>): Promise<Result> {
    const queryRunner = this.dataSource.createQueryRunner();
    try {
      await queryRunner.connect();
      await queryRunner.startTransaction('REPEATABLE READ');
      const result = await work.execute(
        new TypeOrmCatalogReadTransactionScope(queryRunner.manager),
      );
      await queryRunner.commitTransaction();
      return result;
    } catch (error: unknown) {
      if (queryRunner.isTransactionActive) await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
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

class TypeOrmCatalogReadTransactionScope implements CatalogReadTransactionScope {
  public readonly authorReads: TypeOrmAuthorCatalogRepository;
  public readonly instructorAuthorization: CatalogReadInstructorAuthorizationPort;

  public constructor(entityManager: EntityManager) {
    this.authorReads = new TypeOrmAuthorCatalogRepository(entityManager);
    this.instructorAuthorization = new TypeOrmCatalogReadInstructorAuthorizationAdapter(
      entityManager,
    );
  }
}

class TypeOrmCatalogReadInstructorAuthorizationAdapter implements CatalogReadInstructorAuthorizationPort {
  public constructor(private readonly entityManager: EntityManager) {}

  public async hasCurrentInstructorRight(actorId: string): Promise<boolean> {
    const user = await this.entityManager
      .getRepository(UserEntity)
      .createQueryBuilder('user')
      .select('user.id', 'userId')
      .where('user.id = :actorId', { actorId })
      .getRawOne();
    if (user === undefined) return false;
    const projection = await new TypeOrmAccessCapabilityRepository(
      this.entityManager,
    ).findActiveProjectionForUser(actorId);
    if (projection.kind === 'unavailable') throw new IdentityAccessFactsUnavailableFailure();
    return projection.projection.capabilities.includes('instructor');
  }
}
