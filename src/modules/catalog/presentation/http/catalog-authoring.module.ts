import { Module } from '@nestjs/common';
import pino from 'pino';
import { DataSource } from 'typeorm';

import { createPinoHttpOptions } from '#shared/logging/pino-http-options';
import type { Nullable } from '#shared/types/absence.types';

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
import { CatalogMediaBindingPreparationWorker } from '../../infrastructure/jobs/catalog-media-binding-preparation-worker';
import { TypeOrmCatalogMediaBindingPreparationAdapter } from '../../infrastructure/persistence/typeorm-catalog-media-binding-preparation.adapter';
import { TypeOrmCatalogTransactionAdapter } from '../../infrastructure/persistence/typeorm-catalog-transaction.adapter';
import { TypeOrmPublicCatalogRepository } from '../../infrastructure/persistence/repositories/typeorm-public-catalog.repository';
import { TypeOrmEffectiveMinorRevisionRepository } from '../../infrastructure/persistence/repositories/typeorm-effective-minor-revision.repository';
import { TypeOrmCatalogImmutableLessonReadFactory } from '../../infrastructure/persistence/typeorm-catalog-immutable-lesson-read.factory';
import { CatalogAuthoringController } from './controllers/catalog-authoring.controller';
import { CatalogModerationController } from './controllers/catalog-moderation.controller';
import { CatalogPublicController } from './controllers/catalog-public.controller';
import { CatalogAuthorReadController } from './controllers/catalog-author-read.controller';

import { MediaIngestService } from '../../../media/application/services/media-ingest.service';
import {
  MEDIA_INGEST_PERSISTENCE_PORT,
  type MediaIngestPersistencePort,
} from '../../../media/application/interfaces/media-ingest-persistence.port';
import {
  MEDIA_SOURCE_INGRESS_PORT,
  type MediaSourceIngressPort,
} from '../../../media/application/interfaces/media-source-ingress.port';
import {
  MEDIA_STORAGE_PORT,
  type MediaStoragePort,
} from '../../../media/application/interfaces/media-storage.port';
import {
  loadMediaQualifiedLocalProviders,
  type MediaQualifiedLocalProviders,
} from '../../../media/infrastructure/media-qualified-local.providers';
import { TypeOrmMediaIngestPersistence } from '../../../media/infrastructure/persistence/typeorm-media-ingest-persistence';
import { CatalogMediaSourcesController } from '../../../media/presentation/http/controllers/catalog-media-sources.controller';
import { lockCatalogMediaIngestDraft } from '../../infrastructure/persistence/typeorm-catalog-media-ingest-scope';

const MEDIA_QUALIFIED_LOCAL_PROVIDERS = Symbol('MediaQualifiedLocalProviders');
const CATALOG_IMMUTABLE_LESSON_READ_SCOPED_PORTS = Symbol('CatalogImmutableLessonReadScopedPorts');

@Module({
  imports: [IdentityAuthModule],
  controllers: [
    CatalogAuthoringController,
    CatalogModerationController,
    CatalogPublicController,
    CatalogAuthorReadController,
    CatalogMediaSourcesController,
  ],
  providers: [
    {
      provide: CatalogMediaBindingPreparationWorker,
      useFactory: (dataSource: DataSource): CatalogMediaBindingPreparationWorker =>
        new CatalogMediaBindingPreparationWorker({
          preparation: new TypeOrmCatalogMediaBindingPreparationAdapter(dataSource),
          logger: pino(createPinoHttpOptions()),
        }),
      inject: [DataSource],
    },
    CatalogAuthoringService,
    CatalogPublicReadService,
    CatalogAuthorReadService,
    AcquiredRevisionMinorResolver,
    MediaIngestService,
    {
      provide: MEDIA_INGEST_PERSISTENCE_PORT,
      useFactory: (dataSource: DataSource): MediaIngestPersistencePort =>
        new TypeOrmMediaIngestPersistence(dataSource, lockCatalogMediaIngestDraft),
      inject: [DataSource],
    },
    {
      provide: MEDIA_QUALIFIED_LOCAL_PROVIDERS,
      useFactory: loadMediaQualifiedLocalProviders,
    },
    {
      provide: MEDIA_SOURCE_INGRESS_PORT,
      useFactory: (providers: MediaQualifiedLocalProviders): MediaSourceIngressPort =>
        providers.ingress,
      inject: [MEDIA_QUALIFIED_LOCAL_PROVIDERS],
    },
    {
      provide: MEDIA_STORAGE_PORT,
      useFactory: (providers: MediaQualifiedLocalProviders): Nullable<MediaStoragePort> =>
        providers.storage,
      inject: [MEDIA_QUALIFIED_LOCAL_PROVIDERS],
    },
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
  exports: [
    CatalogMediaBindingPreparationWorker,
    STABLE_LESSON_MEMBERSHIP_PORT,
    IMMUTABLE_CONTENT_PROVENANCE_PORT,
  ],
})
export class CatalogAuthoringModule {}
