import { Module, RequestMethod, type MiddlewareConsumer, type NestModule } from '@nestjs/common';

import { IdentityAuthModule } from '../../../identity/presentation/http/identity-auth.module';
import { MEDIA_PROTECTED_FILE_READER_PORT } from '../../../media/application/interfaces/media-protected-file-reader.port';
import { NoCapabilityMediaProtectedFileReader } from '../../../media/application/services/no-capability-media-protected-file-reader';
import { LearningInfrastructureModule } from '../../infrastructure/persistence/learning-infrastructure.module';
import { LearningMediaAccessInfrastructureModule } from '../../infrastructure/persistence/learning-media-access-infrastructure.module';
import { LearningProtectedLessonDeliveryInfrastructureModule } from '../../infrastructure/persistence/learning-protected-lesson-delivery-infrastructure.module';
import { LearnerReviewController } from './controllers/learner-review.controller';
import { LearningController } from './controllers/learning.controller';
import { DirectFreeAcquisitionController } from './controllers/direct-free-acquisition.controller';
import {
  LearningAuthenticatedCsrfGuard,
  LearningAuthenticatedReadGuard,
} from './guards/learning-authentication.guard';
import { setDirectFreeNoStore } from './middleware/direct-free-no-store.middleware';
import { setProtectedLessonContentNoStore } from './middleware/protected-lesson-content-no-store.middleware';

@Module({
  imports: [
    IdentityAuthModule,
    LearningInfrastructureModule,
    LearningMediaAccessInfrastructureModule,
    LearningProtectedLessonDeliveryInfrastructureModule,
  ],
  providers: [
    LearningAuthenticatedReadGuard,
    LearningAuthenticatedCsrfGuard,
    {
      provide: MEDIA_PROTECTED_FILE_READER_PORT,
      useClass: NoCapabilityMediaProtectedFileReader,
    },
  ],
  controllers: [LearningController, LearnerReviewController, DirectFreeAcquisitionController],
})
export class LearningModule implements NestModule {
  public configure(consumer: MiddlewareConsumer): void {
    consumer.apply(setDirectFreeNoStore).forRoutes(DirectFreeAcquisitionController);
    consumer.apply(setProtectedLessonContentNoStore).forRoutes({
      path: 'learning/enrollments/:enrollmentTarget/lessons/:stableLessonId/content',
      method: RequestMethod.GET,
    });
  }
}
