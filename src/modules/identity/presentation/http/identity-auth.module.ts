import { Module } from '@nestjs/common';

import { IdentityAuthConfig } from '../../application/authentication/config/identity-auth.config';
import { IdentityAuthenticationService } from '../../application/authentication/services/identity-authentication.service';
import { IDENTITY_CLOCK } from '../../application/authentication/contracts/identity-clock.contracts';
import { SystemIdentityClock } from '../../application/authentication/services/identity-clock';
import { ScryptPasswordHasher } from '../../application/credentials/services/password-hasher';
import { PASSWORD_RESET_DELIVERY_PORT } from '../../application/recovery/contracts/password-reset-delivery.contracts';
import { IdentityRecoveryService } from '../../application/recovery/services/identity-recovery.service';
import { IdentityPersistenceModule } from '../../infrastructure/persistence/composition/identity-persistence.module';
import { ResendPasswordResetDeliveryAdapter } from '../../infrastructure/recovery/resend-password-reset-delivery.adapter';
import { UnavailablePasswordResetDeliveryAdapter } from '../../infrastructure/recovery/unavailable-password-reset-delivery.adapter';
import { IdentityAuthController } from './controllers/identity-auth.controller';
import { IdentityRecoveryController } from './controllers/identity-recovery.controller';
import { AuthenticatedCsrfGuard } from './guards/authenticated-csrf.guard';
import { AuthenticatedReadGuard } from './guards/authenticated-read.guard';
import { PreAuthCsrfGuard } from './guards/pre-auth-csrf.guard';

@Module({
  imports: [IdentityPersistenceModule],
  controllers: [IdentityAuthController, IdentityRecoveryController],
  providers: [
    IdentityAuthenticationService,
    IdentityRecoveryService,
    AuthenticatedCsrfGuard,
    AuthenticatedReadGuard,
    PreAuthCsrfGuard,
    ScryptPasswordHasher,
    {
      provide: IdentityAuthConfig,
      useFactory: (): IdentityAuthConfig => IdentityAuthConfig.from(process.env),
    },
    { provide: IDENTITY_CLOCK, useClass: SystemIdentityClock },
    {
      provide: PASSWORD_RESET_DELIVERY_PORT,
      inject: [IdentityAuthConfig],
      useFactory: (config: IdentityAuthConfig) => {
        const delivery = config.passwordResetDelivery;
        return delivery === undefined
          ? new UnavailablePasswordResetDeliveryAdapter()
          : new ResendPasswordResetDeliveryAdapter(delivery);
      },
    },
  ],
  exports: [AuthenticatedCsrfGuard, AuthenticatedReadGuard, IdentityAuthenticationService],
})
export class IdentityAuthModule {}
