import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { CatalogAuthoringService } from '../../application/services/catalog-authoring.service';
import { CATALOG_TRANSACTION_PORT } from '../../application/interfaces/catalog.ports';
import { IdentityAuthModule } from '../../../identity/presentation/http/identity-auth.module';
import { TypeOrmCatalogTransactionAdapter } from '../../infrastructure/persistence/typeorm-catalog-transaction.adapter';
import { CatalogAuthoringController } from './controllers/catalog-authoring.controller';
import { CatalogModerationController } from './controllers/catalog-moderation.controller';

@Module({
  imports: [IdentityAuthModule],
  controllers: [CatalogAuthoringController, CatalogModerationController],
  providers: [
    CatalogAuthoringService,
    {
      provide: CATALOG_TRANSACTION_PORT,
      useFactory: (dataSource: DataSource): TypeOrmCatalogTransactionAdapter =>
        new TypeOrmCatalogTransactionAdapter(dataSource),
      inject: [DataSource],
    },
  ],
})
export class CatalogAuthoringModule {}
