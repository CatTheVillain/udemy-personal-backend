import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { TypeOrmCatalogLearningSnapshotFactory } from '../../../catalog/infrastructure/persistence/typeorm-catalog-learning-snapshot.factory';
import {
  LEARNING_MEDIA_ACCESS_PORT,
  type LearningMediaAccessPort,
} from '../../application/interfaces/learning-media-access.port';
import { ActorEnrollmentTargetHintReadAdapter } from './actor-enrollment-target-hint.read-adapter';
import { LearningCatalogMediaReadProvider } from './learning-catalog-media-read.provider';
import { LearningMediaAccessTransactionAdapter } from './learning-media-access-transaction.adapter';
import { LearningSelectedMinorReadinessBranchFactory } from './learning-selected-minor-readiness-branch.factory';
import { EnrollmentPersistenceMapper } from './mappers/enrollment.persistence-mapper';
import { EnrollmentTargetHintReadMapper } from './mappers/enrollment-target-hint.read-mapper';
import { TypeOrmLearningMediaAccessFactory } from './typeorm-learning-media-access.factory';

@Module({
  providers: [
    {
      provide: LEARNING_MEDIA_ACCESS_PORT,
      inject: [DataSource],
      useFactory: (dataSource: DataSource): LearningMediaAccessPort =>
        new LearningMediaAccessTransactionAdapter({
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
  exports: [LEARNING_MEDIA_ACCESS_PORT],
})
export class LearningMediaAccessInfrastructureModule {}
