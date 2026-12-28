import { DataSource, DataSourceOptions } from 'typeorm';
import { TypeOrmModuleOptions } from '@nestjs/typeorm';

import { AccessCapabilityEntity } from '../entities/access-capability.entity';
import { AccessChangeEntity } from '../entities/access-change.entity';
import { AccessCommandReceiptEntity } from '../entities/access-command-receipt.entity';
import { LoginThrottleEntity } from '../entities/login-throttle.entity';
import { RegistrationThrottleEntity } from '../entities/registration-throttle.entity';
import { PasswordResetDeliveryIntentEntity } from '../entities/password-reset-delivery-intent.entity';
import { PasswordResetThrottleEntity } from '../entities/password-reset-throttle.entity';
import { PasswordResetTokenEntity } from '../entities/password-reset-token.entity';
import { SessionEntity } from '../entities/session.entity';
import { UserEntity } from '../entities/user.entity';
import { CatalogMediaBindingEntity } from '../../../../catalog/infrastructure/persistence/entities/catalog-media-binding.entity';
import { CatalogMediaBindingPreparationReceiptEntity } from '../../../../catalog/infrastructure/persistence/entities/catalog-media-binding-preparation-receipt.entity';
import { CatalogMediaBindingSealEntity } from '../../../../catalog/infrastructure/persistence/entities/catalog-media-binding-seal.entity';
import { CourseEntity } from '../../../../catalog/infrastructure/persistence/entities/course.entity';
import { CourseRevisionEntity } from '../../../../catalog/infrastructure/persistence/entities/course-revision.entity';
import { CourseRevisionLessonEntity } from '../../../../catalog/infrastructure/persistence/entities/course-revision-lesson.entity';
import { CoursePublicationHistoryEntity } from '../../../../catalog/infrastructure/persistence/entities/course-publication-history.entity';
import { CoursePublicListingEntity } from '../../../../catalog/infrastructure/persistence/entities/course-public-listing.entity';
import { CoursePublicVisibilityEventAffectedLessonEntity } from '../../../../catalog/infrastructure/persistence/entities/course-public-visibility-event-affected-lesson.entity';
import { CoursePublicVisibilityEventEntity } from '../../../../catalog/infrastructure/persistence/entities/course-public-visibility-event.entity';
import { CoursePublicVisibilityStateEntity } from '../../../../catalog/infrastructure/persistence/entities/course-public-visibility-state.entity';
import { AttemptReservationEntity } from '../../../../commerce/infrastructure/persistence/entities/attempt-reservation.entity';
import { CartEntity } from '../../../../commerce/infrastructure/persistence/entities/cart.entity';
import { CartItemEntity } from '../../../../commerce/infrastructure/persistence/entities/cart-item.entity';
import { CommerceReceiptEntity } from '../../../../commerce/infrastructure/persistence/entities/commerce-receipt.entity';
import { FundingAccountEntity } from '../../../../commerce/infrastructure/persistence/entities/funding-account.entity';
import { OrderEntity } from '../../../../commerce/infrastructure/persistence/entities/order.entity';
import { OrderItemEntity } from '../../../../commerce/infrastructure/persistence/entities/order-item.entity';
import { SettlementAttemptEntity } from '../../../../commerce/infrastructure/persistence/entities/settlement-attempt.entity';
import { CommerceOutboxEventEntity } from '../../../../commerce/infrastructure/persistence/entities/commerce-outbox-event.entity';
import { SyntheticNotificationDeliveryEntity } from '../../../../commerce/infrastructure/persistence/entities/synthetic-notification-delivery.entity';
import { AddCatalogInitialAuthoring1760918400000 } from '../../../../../migrations/1760918400000-add-catalog-initial-authoring';
import { AddCatalogInitialModerationPublication1761004800000 } from '../../../../../migrations/1761004800000-add-catalog-initial-moderation-publication';
import { AddCatalogInitialPublicListing1761091200000 } from '../../../../../migrations/1761091200000-add-catalog-initial-public-listing';
import { AddCatalogPublicVisibility1761177600000 } from '../../../../../migrations/1761177600000-add-catalog-public-visibility';
import { AddCatalogLaterRevisionPublicationHistory1761264000000 } from '../../../../../migrations/1761264000000-add-catalog-later-revision-publication-history';
import { AddCommerceReceipts1761350400000 } from '../../../../../migrations/1761350400000-add-commerce-receipts';
import { AddCommerceFundingLedger1761436800000 } from '../../../../../migrations/1761436800000-add-commerce-funding-ledger';
import { AddCommerceCartAndOrderItems1761523200000 } from '../../../../../migrations/1761523200000-add-commerce-cart-and-order-items';
import { AddCommerceOutboxNotificationDelivery1761609600000 } from '../../../../../migrations/1761609600000-add-commerce-outbox-notification-delivery';
import { AddIdentityAccessAdministration1760832000000 } from '../../../../../migrations/1760832000000-add-identity-access-administration';
import { InitialIdentityPersistence1760194800000 } from '../../../../../migrations/1760194800000-initial-identity-persistence';
import { AddIdentityPersistenceInvariants1760194800001 } from '../../../../../migrations/1760194800001-add-identity-persistence-invariants';
import { AddIdentityThrottleKeyOwners1760270400000 } from '../../../../../migrations/1760270400000-add-identity-throttle-key-owners';
import { AddIdentityBootstrapRetentionIndex1760356800000 } from '../../../../../migrations/1760356800000-add-identity-bootstrap-retention-index';
import { AddIdentityThrottleRetentionIndexes1760443200000 } from '../../../../../migrations/1760443200000-add-identity-throttle-retention-indexes';
import { AddIdentityPasswordRecovery1761696000000 } from '../../../../../migrations/1761696000000-add-identity-password-recovery';

import { MediaSourceAssociationEntity } from '../../../../media/infrastructure/persistence/entities/media-source-association.entity';
import { MediaFileOperationEntity } from '../../../../media/infrastructure/persistence/entities/media-file-operation.entity';
import { AddMediaCatalogSources1761782400000 } from '../../../../../migrations/1761782400000-add-media-catalog-sources';

import { MediaOwnerIngestLeaseEntity } from '../../../../media/infrastructure/persistence/entities/media-owner-ingest-lease.entity';
import { AddMediaIngestDurability1761868800000 } from '../../../../../migrations/1761868800000-add-media-ingest-durability';

import { AddCatalogMediaBindingSeals1761955200000 } from '../../../../../migrations/1761955200000-add-catalog-media-binding-seals';
import { AddLearningEnrollmentAndProgress1762041600000 } from '../../../../../migrations/1762041600000-add-learning-enrollment-and-progress';
import { AddLearningLearnerReviews1762128000000 } from '../../../../../migrations/1762128000000-add-learning-learner-reviews';
import { AddCatalogMediaBindingPreparationReceipts1762300800000 } from '../../../../../migrations/1762300800000-add-catalog-media-binding-preparation-receipts';
import { AddLearningEnrollmentOrganization1762387200000 } from '../../../../../migrations/1762387200000-add-learning-enrollment-organization';
import { AddMediaImmutableContent1762473600000 } from '../../../../../migrations/1762473600000-add-media-immutable-content';
import { AddMediaFileEffects1762560000000 } from '../../../../../migrations/1762560000000-add-media-file-effects';
import { AddLearningDirectFreeAcquisitions1762214400000 } from '../../../../../migrations/1762214400000-add-learning-direct-free-acquisitions';
import { DirectFreeAcquisitionRequestEntity } from '../../../../learning/infrastructure/persistence/entities/direct-free-acquisition-request.entity';
import { EnrollmentEntity } from '../../../../learning/infrastructure/persistence/entities/enrollment.entity';
import { LearnerReviewEntity } from '../../../../learning/infrastructure/persistence/entities/learner-review.entity';
import { LessonProgressEntity } from '../../../../learning/infrastructure/persistence/entities/lesson-progress.entity';

const POSTGRES_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

export interface IdentityDatabaseOptions {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly password: string;
  readonly database: string;
  readonly schema: string;
}

export function createIdentityDatabaseOptions(options: IdentityDatabaseOptions): DataSourceOptions {
  assertSafePostgresIdentifier(options.schema);

  return {
    type: 'postgres',
    host: options.host,
    port: options.port,
    username: options.username,
    password: options.password,
    database: options.database,
    schema: options.schema,
    synchronize: false,
    entities: [
      UserEntity,
      SessionEntity,
      RegistrationThrottleEntity,
      LoginThrottleEntity,
      PasswordResetTokenEntity,
      PasswordResetDeliveryIntentEntity,
      PasswordResetThrottleEntity,
      AccessCapabilityEntity,
      AccessChangeEntity,
      AccessCommandReceiptEntity,
      CourseEntity,
      CourseRevisionEntity,
      CourseRevisionLessonEntity,
      CatalogMediaBindingEntity,
      CatalogMediaBindingSealEntity,
      CatalogMediaBindingPreparationReceiptEntity,
      MediaSourceAssociationEntity,
      MediaFileOperationEntity,
      MediaOwnerIngestLeaseEntity,
      CoursePublicationHistoryEntity,
      CoursePublicListingEntity,
      CoursePublicVisibilityStateEntity,
      CoursePublicVisibilityEventEntity,
      CoursePublicVisibilityEventAffectedLessonEntity,
      CommerceReceiptEntity,
      FundingAccountEntity,
      CartEntity,
      CartItemEntity,
      OrderEntity,
      OrderItemEntity,
      SettlementAttemptEntity,
      AttemptReservationEntity,
      CommerceOutboxEventEntity,
      SyntheticNotificationDeliveryEntity,
      EnrollmentEntity,
      DirectFreeAcquisitionRequestEntity,
      LessonProgressEntity,
      LearnerReviewEntity,
    ],
    migrations: [
      InitialIdentityPersistence1760194800000,
      AddIdentityPersistenceInvariants1760194800001,
      AddIdentityThrottleKeyOwners1760270400000,
      AddIdentityBootstrapRetentionIndex1760356800000,
      AddIdentityThrottleRetentionIndexes1760443200000,
      AddIdentityAccessAdministration1760832000000,
      AddCatalogInitialAuthoring1760918400000,
      AddCatalogInitialModerationPublication1761004800000,
      AddCatalogInitialPublicListing1761091200000,
      AddCatalogPublicVisibility1761177600000,
      AddCatalogLaterRevisionPublicationHistory1761264000000,
      AddCommerceReceipts1761350400000,
      AddCommerceFundingLedger1761436800000,
      AddCommerceCartAndOrderItems1761523200000,
      AddCommerceOutboxNotificationDelivery1761609600000,
      AddIdentityPasswordRecovery1761696000000,
      AddMediaCatalogSources1761782400000,
      AddMediaIngestDurability1761868800000,
      AddCatalogMediaBindingSeals1761955200000,
      AddLearningEnrollmentAndProgress1762041600000,
      AddLearningLearnerReviews1762128000000,
      AddLearningDirectFreeAcquisitions1762214400000,
      AddCatalogMediaBindingPreparationReceipts1762300800000,
      AddLearningEnrollmentOrganization1762387200000,
      AddMediaImmutableContent1762473600000,
      AddMediaFileEffects1762560000000,
    ],
  };
}

export function createNestIdentityDatabaseOptions(
  options: IdentityDatabaseOptions,
): TypeOrmModuleOptions {
  return {
    ...createIdentityDatabaseOptions(options),
    retryAttempts: 1,
    verboseRetryLog: false,
  };
}

export function createIdentityDataSource(options: IdentityDatabaseOptions): DataSource {
  return new DataSource(createIdentityDatabaseOptions(options));
}

function assertSafePostgresIdentifier(value: string): void {
  if (!POSTGRES_IDENTIFIER.test(value)) {
    throw new Error('Invalid PostgreSQL schema identifier.');
  }
}
