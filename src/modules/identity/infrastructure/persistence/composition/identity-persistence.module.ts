import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { IDENTITY_TRANSACTION_PORT } from '../../../application/interfaces/identity.ports';
import { AccessCapabilityEntity } from '../entities/access-capability.entity';
import { AccessChangeEntity } from '../entities/access-change.entity';
import { AccessCommandReceiptEntity } from '../entities/access-command-receipt.entity';
import { LoginThrottleEntity } from '../entities/login-throttle.entity';
import { PasswordResetDeliveryIntentEntity } from '../entities/password-reset-delivery-intent.entity';
import { PasswordResetThrottleEntity } from '../entities/password-reset-throttle.entity';
import { PasswordResetTokenEntity } from '../entities/password-reset-token.entity';
import { RegistrationThrottleEntity } from '../entities/registration-throttle.entity';
import { SessionEntity } from '../entities/session.entity';
import { UserEntity } from '../entities/user.entity';
import { IdentityMediaStartGrantReaderFactory } from '../typeorm-identity-media-start-grant-reader.factory';
import { TypeOrmIdentityTransactionAdapter } from '../typeorm-identity-transaction.adapter';

@Module({
  imports: [
    TypeOrmModule.forFeature([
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
    ]),
  ],
  providers: [
    IdentityMediaStartGrantReaderFactory,
    {
      provide: IDENTITY_TRANSACTION_PORT,
      useFactory: (dataSource: DataSource): TypeOrmIdentityTransactionAdapter =>
        new TypeOrmIdentityTransactionAdapter(dataSource),
      inject: [DataSource],
    },
  ],
  exports: [IDENTITY_TRANSACTION_PORT, IdentityMediaStartGrantReaderFactory],
})
export class IdentityPersistenceModule {}
