import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { CatalogMediaStartPersistenceModule } from '../../../catalog/infrastructure/persistence/composition/catalog-media-start-persistence.module';
import { CatalogMediaStartContextReaderFactory } from '../../../catalog/infrastructure/persistence/typeorm-catalog-media-start-context-reader.factory';
import { IdentityPersistenceModule } from '../../../identity/infrastructure/persistence/composition/identity-persistence.module';
import { IdentityMediaStartGrantReaderFactory } from '../../../identity/infrastructure/persistence/typeorm-identity-media-start-grant-reader.factory';
import { TypeOrmMediaStartAdmissionFactory } from './typeorm-media-start-admission.factory';

/** Makes the private START use case available without mounting a transport or an effect adapter. */
@Module({
  imports: [CatalogMediaStartPersistenceModule, IdentityPersistenceModule],
  providers: [
    {
      provide: TypeOrmMediaStartAdmissionFactory,
      useFactory: (
        dataSource: DataSource,
        catalog: CatalogMediaStartContextReaderFactory,
        identity: IdentityMediaStartGrantReaderFactory,
      ): TypeOrmMediaStartAdmissionFactory =>
        new TypeOrmMediaStartAdmissionFactory(dataSource, catalog, identity),
      inject: [
        DataSource,
        CatalogMediaStartContextReaderFactory,
        IdentityMediaStartGrantReaderFactory,
      ],
    },
  ],
  exports: [TypeOrmMediaStartAdmissionFactory],
})
export class MediaPrivateStartAdmissionModule {}
