import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { TypeOrmCatalogLearningSnapshotFactory } from '../../../catalog/infrastructure/persistence/typeorm-catalog-learning-snapshot.factory';
import {
  LEARNING_PROTECTED_LESSON_DELIVERY_PORT,
  type LearningProtectedLessonDeliveryPort,
} from '../../application/interfaces/learning-protected-lesson-delivery.port';
import { ActorEnrollmentTargetHintReadAdapter } from './actor-enrollment-target-hint.read-adapter';
import { LearningCatalogMediaReadProvider } from './learning-catalog-media-read.provider';
import { LearningProtectedLessonDeliveryTransactionAdapter } from './learning-protected-lesson-delivery-transaction.adapter';
import { LearningSelectedMinorReadinessBranchFactory } from './learning-selected-minor-readiness-branch.factory';
import { EnrollmentPersistenceMapper } from './mappers/enrollment.persistence-mapper';
import { EnrollmentTargetHintReadMapper } from './mappers/enrollment-target-hint.read-mapper';
import { TypeOrmLearningMediaAccessFactory } from './typeorm-learning-media-access.factory';

@Module({
  providers: [
    {
      provide: LEARNING_PROTECTED_LESSON_DELIVERY_PORT,
      inject: [DataSource],
      useFactory: (dataSource: DataSource): LearningProtectedLessonDeliveryPort =>
        new LearningProtectedLessonDeliveryTransactionAdapter({
          dataSource,
          hintReadAdapter: new ActorEnrollmentTargetHintReadAdapter({
            dataSource,
            mapper: new EnrollmentTargetHintReadMapper(),
          }),
          mediaAccessFactory: new TypeOrmLearningMediaAccessFactory({
            enrollmentMapper: new EnrollmentPersistenceMapper(),
            catalogFactory: TypeOrmCatalogLearningSnapshotFactory,
            mediaReadProvider: new LearningCatalogMediaReadProvider(),
            selectedMinorReadinessBranchFactory: new LearningSelectedMinorReadinessBranchFactory(),
          }),
        }),
    },
  ],
  exports: [LEARNING_PROTECTED_LESSON_DELIVERY_PORT],
})
export class LearningProtectedLessonDeliveryInfrastructureModule {}
