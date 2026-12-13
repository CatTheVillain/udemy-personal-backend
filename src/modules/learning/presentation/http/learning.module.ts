import { Module } from '@nestjs/common';

import { IdentityAuthModule } from '../../../identity/presentation/http/identity-auth.module';
import { LearningInfrastructureModule } from '../../infrastructure/persistence/learning-infrastructure.module';
import { LearningMediaAccessInfrastructureModule } from '../../infrastructure/persistence/learning-media-access-infrastructure.module';
import { LearnerReviewController } from './controllers/learner-review.controller';
import { LearningController } from './controllers/learning.controller';
import {
  LearningAuthenticatedCsrfGuard,
  LearningAuthenticatedReadGuard,
} from './guards/learning-authentication.guard';

@Module({
  imports: [
    IdentityAuthModule,
    LearningInfrastructureModule,
    LearningMediaAccessInfrastructureModule,
  ],
  providers: [LearningAuthenticatedReadGuard, LearningAuthenticatedCsrfGuard],
  controllers: [LearningController, LearnerReviewController],
})
export class LearningModule {}
