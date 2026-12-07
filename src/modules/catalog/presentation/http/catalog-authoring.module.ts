import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { CatalogAuthoringService } from '../../application/services/catalog-authoring.service';
import { CatalogPublicReadService } from '../../application/services/catalog-public-read.service';
import { CatalogAuthorReadService } from '../../application/services/catalog-author-read.service';
import { CATALOG_TRANSACTION_PORT } from '../../application/interfaces/catalog.ports';
import { CATALOG_PUBLIC_READ_PORT } from '../../application/interfaces/catalog-public-read.port';
import { EFFECTIVE_MINOR_REVISION_PORT } from '../../application/interfaces/catalog-effective-minor.port';
import { CatalogImmutableLessonReadScopedPorts } from '../../application/interfaces/catalog-immutable-lesson-read-scoped-ports';
import {
  STABLE_LESSON_MEMBERSHIP_PORT,
  StableLessonMembershipPort,
} from '../../application/interfaces/stable-lesson-membership.port';
import {
  IMMUTABLE_CONTENT_PROVENANCE_PORT,
  ImmutableContentProvenancePort,
} from '../../application/interfaces/immutable-content-provenance.port';
import { AcquiredRevisionMinorResolver } from '../../application/services/acquired-revision-minor-resolver';
import { IdentityAuthModule } from '../../../identity/presentation/http/identity-auth.module';
import { TypeOrmCatalogTransactionAdapter } from '../../infrastructure/persistence/typeorm-catalog-transaction.adapter';
import { TypeOrmPublicCatalogRepository } from '../../infrastructure/persistence/repositories/typeorm-public-catalog.repository';
import { TypeOrmEffectiveMinorRevisionRepository } from '../../infrastructure/persistence/repositories/typeorm-effective-minor-revision.repository';
import { TypeOrmCatalogImmutableLessonReadFactory } from '../../infrastructure/persistence/typeorm-catalog-immutable-lesson-read.factory';
import { CatalogAuthoringController } from './controllers/catalog-authoring.controller';
import { CatalogModerationController } from './controllers/catalog-moderation.controller';
import { CatalogPublicController } from './controllers/catalog-public.controller';
import { CatalogAuthorReadController } from './controllers/catalog-author-read.controller';

const CATALOG_IMMUTABLE_LESSON_READ_SCOPED_PORTS = Symbol('CatalogImmutableLessonReadScopedPorts');

@Module({
  imports: [IdentityAuthModule],
  controllers: [
    CatalogAuthoringController,
    CatalogModerationController,
    CatalogPublicController,
    CatalogAuthorReadController,
  ],
  providers: [
    CatalogAuthoringService,
    CatalogPublicReadService,
    CatalogAuthorReadService,
    AcquiredRevisionMinorResolver,
    {
      provide: CATALOG_TRANSACTION_PORT,
      useFactory: (dataSource: DataSource): TypeOrmCatalogTransactionAdapter =>
        new TypeOrmCatalogTransactionAdapter(dataSource),
      inject: [DataSource],
    },
    {
      provide: CATALOG_PUBLIC_READ_PORT,
      useFactory: (dataSource: DataSource): TypeOrmPublicCatalogRepository =>
        new TypeOrmPublicCatalogRepository(dataSource),
      inject: [DataSource],
    },
    {
      provide: EFFECTIVE_MINOR_REVISION_PORT,
      useFactory: (dataSource: DataSource): TypeOrmEffectiveMinorRevisionRepository =>
        new TypeOrmEffectiveMinorRevisionRepository(dataSource),
      inject: [DataSource],
    },
    {
      // Standalone Nest tokens use committed reads; transactional callers bind their own manager.
      provide: CATALOG_IMMUTABLE_LESSON_READ_SCOPED_PORTS,
      useFactory: (dataSource: DataSource): CatalogImmutableLessonReadScopedPorts =>
        TypeOrmCatalogImmutableLessonReadFactory.withManager(dataSource.manager),
      inject: [DataSource],
    },
    {
      provide: STABLE_LESSON_MEMBERSHIP_PORT,
      useFactory: (ports: CatalogImmutableLessonReadScopedPorts): StableLessonMembershipPort =>
        ports.membership,
      inject: [CATALOG_IMMUTABLE_LESSON_READ_SCOPED_PORTS],
    },
    {
      provide: IMMUTABLE_CONTENT_PROVENANCE_PORT,
      useFactory: (ports: CatalogImmutableLessonReadScopedPorts): ImmutableContentProvenancePort =>
        ports.provenance,
      inject: [CATALOG_IMMUTABLE_LESSON_READ_SCOPED_PORTS],
    },
  ],
  exports: [STABLE_LESSON_MEMBERSHIP_PORT, IMMUTABLE_CONTENT_PROVENANCE_PORT],
})
export class CatalogAuthoringModule {}
