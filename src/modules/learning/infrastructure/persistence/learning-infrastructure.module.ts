import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';

import {
  REVOKE_ACQUISITION_ACCESS_PORT,
  type RevokeAcquisitionAccessPort,
} from '../../application/contracts/revoke-acquisition.contracts';
import {
  LEARNER_REVIEW_TRANSACTION_PORT,
  type LearnerReviewTransactionPort,
} from '../../application/interfaces/learner-review-transaction.port';
import { LearningCurriculumService } from '../../application/services/learning-curriculum.service';
import { AcquireDirectFreeCourse } from '../../application/services/acquire-direct-free-course';
import { LessonProgressService } from '../../application/services/lesson-progress.service';
import { MyLearningService } from '../../application/services/my-learning.service';
import { LearningOrganizationService } from '../../application/services/learning-organization.service';
import { RevokeAcquisitionAccess } from '../../application/services/revoke-acquisition-access';
import { ActorEnrollmentTargetHintReadAdapter } from './actor-enrollment-target-hint.read-adapter';
import { EnrollmentTargetHintReadMapper } from './mappers/enrollment-target-hint.read-mapper';
import { RevokeAcquisitionInputMapper } from './revoke-acquisition-input.mapper';
import { TypeOrmLearningReviewTransactionAdapter } from './typeorm-learning-review-transaction.adapter';
import { TypeOrmLearningTransactionAdapter } from './typeorm-learning-transaction.adapter';
import { TypeOrmDirectFreeAcquisitionTransactionAdapter } from './typeorm-direct-free-acquisition-transaction.adapter';

@Module({
  providers: [
    {
      provide: AcquireDirectFreeCourse,
      inject: [DataSource],
      useFactory: (dataSource: DataSource): AcquireDirectFreeCourse =>
        new AcquireDirectFreeCourse(new TypeOrmDirectFreeAcquisitionTransactionAdapter(dataSource)),
    },
    {
      provide: TypeOrmLearningTransactionAdapter,
      inject: [DataSource],
      useFactory: (dataSource: DataSource): TypeOrmLearningTransactionAdapter =>
        new TypeOrmLearningTransactionAdapter(dataSource),
    },
    {
      provide: ActorEnrollmentTargetHintReadAdapter,
      inject: [DataSource],
      useFactory: (dataSource: DataSource): ActorEnrollmentTargetHintReadAdapter =>
        new ActorEnrollmentTargetHintReadAdapter({
          dataSource,
          mapper: new EnrollmentTargetHintReadMapper(),
        }),
    },
    {
      provide: LearningCurriculumService,
      inject: [ActorEnrollmentTargetHintReadAdapter, TypeOrmLearningTransactionAdapter],
      useFactory: (
        hints: ActorEnrollmentTargetHintReadAdapter,
        transaction: TypeOrmLearningTransactionAdapter,
      ): LearningCurriculumService => new LearningCurriculumService(hints, transaction),
    },
    {
      provide: LessonProgressService,
      inject: [ActorEnrollmentTargetHintReadAdapter, TypeOrmLearningTransactionAdapter],
      useFactory: (
        hints: ActorEnrollmentTargetHintReadAdapter,
        transaction: TypeOrmLearningTransactionAdapter,
      ): LessonProgressService => new LessonProgressService(hints, transaction),
    },
    {
      provide: MyLearningService,
      inject: [TypeOrmLearningTransactionAdapter],
      useFactory: (transaction: TypeOrmLearningTransactionAdapter): MyLearningService =>
        new MyLearningService(transaction),
    },
    {
      provide: LearningOrganizationService,
      inject: [TypeOrmLearningTransactionAdapter],
      useFactory: (transaction: TypeOrmLearningTransactionAdapter): LearningOrganizationService =>
        new LearningOrganizationService(transaction),
    },
    {
      provide: REVOKE_ACQUISITION_ACCESS_PORT,
      inject: [TypeOrmLearningTransactionAdapter],
      useFactory: (transaction: TypeOrmLearningTransactionAdapter): RevokeAcquisitionAccessPort => {
        const command = new RevokeAcquisitionAccess(transaction);
        const mapper = new RevokeAcquisitionInputMapper();
        return {
          revokeAcquisitionAccess: async (input) => command.execute(mapper.toInput(input)),
        };
      },
    },
    {
      provide: LEARNER_REVIEW_TRANSACTION_PORT,
      inject: [DataSource],
      useFactory: (dataSource: DataSource): LearnerReviewTransactionPort =>
        new TypeOrmLearningReviewTransactionAdapter(dataSource),
    },
  ],
  exports: [
    AcquireDirectFreeCourse,
    LearningCurriculumService,
    LessonProgressService,
    MyLearningService,
    LearningOrganizationService,
    REVOKE_ACQUISITION_ACCESS_PORT,
    LEARNER_REVIEW_TRANSACTION_PORT,
  ],
})
export class LearningInfrastructureModule {}
