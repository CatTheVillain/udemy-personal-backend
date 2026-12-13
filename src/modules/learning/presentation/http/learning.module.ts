import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';

import { IdentityAuthModule } from '../../../identity/presentation/http/identity-auth.module';
import { LearningInfrastructureModule } from '../../infrastructure/persistence/learning-infrastructure.module';
import { LearningMediaAccessInfrastructureModule } from '../../infrastructure/persistence/learning-media-access-infrastructure.module';
import { LearnerReviewController } from './controllers/learner-review.controller';
import { LearningController } from './controllers/learning.controller';
import { DirectFreeAcquisitionController } from './controllers/direct-free-acquisition.controller';
import {
  LearningAuthenticatedCsrfGuard,
  LearningAuthenticatedReadGuard,
} from './guards/learning-authentication.guard';
import { setDirectFreeNoStore } from './middleware/direct-free-no-store.middleware';

@Module({
  imports: [
    IdentityAuthModule,
    LearningInfrastructureModule,
    LearningMediaAccessInfrastructureModule,
  ],
  providers: [LearningAuthenticatedReadGuard, LearningAuthenticatedCsrfGuard],
  controllers: [LearningController, LearnerReviewController, DirectFreeAcquisitionController],
})
export class LearningModule implements NestModule {
  public configure(consumer: MiddlewareConsumer): void {
    consumer.apply(setDirectFreeNoStore).forRoutes(DirectFreeAcquisitionController);
  }
}
