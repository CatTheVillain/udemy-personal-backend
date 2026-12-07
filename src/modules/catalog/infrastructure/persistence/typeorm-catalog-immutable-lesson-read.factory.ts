import { EntityManager } from 'typeorm';

import { CatalogImmutableLessonReadScopedPorts } from '../../application/interfaces/catalog-immutable-lesson-read-scoped-ports';
import { TypeOrmImmutableContentProvenanceRepository } from './repositories/typeorm-immutable-content-provenance.repository';
import { TypeOrmStableLessonMembershipRepository } from './repositories/typeorm-stable-lesson-membership.repository';

/** Binds immutable lesson reads to the caller's exact TypeORM transaction manager. */
export class TypeOrmCatalogImmutableLessonReadFactory {
  public static withManager(manager: EntityManager): CatalogImmutableLessonReadScopedPorts {
    return {
      membership: new TypeOrmStableLessonMembershipRepository(manager),
      provenance: new TypeOrmImmutableContentProvenanceRepository(manager),
    };
  }
}
