import {
  PasswordResetDeliveryIntent,
  PasswordResetThrottle,
  PasswordResetToken,
  PasswordResetTokenOwner,
} from '../../../domain/password-recovery.types';
import { PasswordResetDeliveryIntentEntity } from '../entities/password-reset-delivery-intent.entity';
import { PasswordResetThrottleEntity } from '../entities/password-reset-throttle.entity';
import { PasswordResetTokenEntity } from '../entities/password-reset-token.entity';

export class PasswordRecoveryPersistenceMapper {
  public static toTokenEntity(token: PasswordResetToken): PasswordResetTokenEntity {
    return Object.assign(new PasswordResetTokenEntity(), {
      id: token.id,
      userId: token.userId,
      tokenHash: token.tokenHash,
      issuedAt: token.issuedAt,
      expiresAt: token.expiresAt,
      revokedAt: token.revokedAt,
      consumedAt: token.consumedAt,
    });
  }

  public static toTokenOwner(entity: PasswordResetTokenEntity): PasswordResetTokenOwner {
    return { id: entity.id, userId: entity.userId };
  }

  public static toIntentEntity(
    intent: PasswordResetDeliveryIntent,
  ): PasswordResetDeliveryIntentEntity {
    return Object.assign(new PasswordResetDeliveryIntentEntity(), {
      id: intent.id,
      resetTokenId: intent.resetTokenId,
      state: intent.state,
      createdAt: intent.createdAt,
      updatedAt: intent.updatedAt,
    });
  }

  public static toThrottleEntity(throttle: PasswordResetThrottle): PasswordResetThrottleEntity {
    return Object.assign(new PasswordResetThrottleEntity(), {
      id: throttle.id,
      keyHash: throttle.keyHash,
      windowStartedAt: throttle.windowStartedAt,
      expiresAt: throttle.expiresAt,
      attemptCount: throttle.attemptCount,
    });
  }
}
