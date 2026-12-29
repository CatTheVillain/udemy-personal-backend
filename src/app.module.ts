import { Module } from '@nestjs/common';

import { HelloController } from './modules/system/hello/hello.controller';
import { IdentityDatabaseModule } from './modules/identity/infrastructure/persistence/composition/identity-database.module';
import { IdentityPersistenceModule } from './modules/identity/infrastructure/persistence/composition/identity-persistence.module';
import { IdentityAuthModule } from './modules/identity/presentation/http/identity-auth.module';
import { CatalogAuthoringModule } from './modules/catalog/presentation/http/catalog-authoring.module';
import { LearningModule } from './modules/learning/presentation/http/learning.module';
import { CommerceModule } from './modules/commerce/presentation/http/commerce.module';
import { MediaPrivateFinalizationModule } from './modules/media/infrastructure/composition/media-private-finalization.module';
import { MediaPrivateStartAdmissionModule } from './modules/media/infrastructure/composition/media-private-start-admission.module';

@Module({
  imports: [
    IdentityDatabaseModule,
    IdentityPersistenceModule,
    IdentityAuthModule,
    CatalogAuthoringModule,
    LearningModule,
    CommerceModule,
    MediaPrivateFinalizationModule,
    MediaPrivateStartAdmissionModule,
  ],
  controllers: [HelloController],
})
export class AppModule {}
