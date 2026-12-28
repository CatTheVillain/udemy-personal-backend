import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';

import type { MediaSourceIngressPort } from '../../application/interfaces/media-source-ingress.port';
import {
  loadMediaQualifiedLocalIngress,
  MEDIA_QUALIFIED_LOCAL_INGRESS,
} from '../media-qualified-local.providers';
import { TypeOrmMediaFileFinalizationComposer } from './typeorm-media-file-finalization-composer';

/** Composes the private MDI-003 path without registering a transport or serving capability. */
@Module({
  providers: [
    {
      provide: MEDIA_QUALIFIED_LOCAL_INGRESS,
      useFactory: (): MediaSourceIngressPort => loadMediaQualifiedLocalIngress(),
    },
    {
      provide: TypeOrmMediaFileFinalizationComposer,
      useFactory: (
        dataSource: DataSource,
        ingress: MediaSourceIngressPort,
      ): TypeOrmMediaFileFinalizationComposer =>
        new TypeOrmMediaFileFinalizationComposer(dataSource, ingress),
      inject: [DataSource, MEDIA_QUALIFIED_LOCAL_INGRESS],
    },
  ],
  exports: [TypeOrmMediaFileFinalizationComposer],
})
export class MediaPrivateFinalizationModule {}
