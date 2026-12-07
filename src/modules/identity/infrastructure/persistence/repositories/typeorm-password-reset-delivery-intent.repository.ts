import { EntityManager, In } from 'typeorm';

import { PasswordResetDeliveryIntentRepositoryPort } from '../../../application/recovery/interfaces/password-recovery.ports';
import {
  PasswordResetDeliveryIntent,
  PasswordResetDeliveryTerminalState,
} from '../../../domain/password-recovery.types';
import { PasswordResetDeliveryIntentEntity } from '../entities/password-reset-delivery-intent.entity';
import { PasswordRecoveryPersistenceMapper } from '../mappers/password-recovery.persistence-mapper';

export class TypeOrmPasswordResetDeliveryIntentRepository implements PasswordResetDeliveryIntentRepositoryPort {
  public constructor(private readonly manager: EntityManager) {}

  public async insert(intent: PasswordResetDeliveryIntent): Promise<void> {
    await this.manager
      .getRepository(PasswordResetDeliveryIntentEntity)
      .insert(PasswordRecoveryPersistenceMapper.toIntentEntity(intent));
  }

  public async supersedeUnconfirmed(resetTokenIds: readonly string[]): Promise<void> {
    if (resetTokenIds.length === 0) return;
    await this.manager
      .getRepository(PasswordResetDeliveryIntentEntity)
      .update(
        { resetTokenId: In(resetTokenIds), state: In(['pending', 'unknown']) },
        { state: 'superseded', updatedAt: () => 'greatest(created_at, clock_timestamp())' },
      );
  }

  public async acknowledgePending(
    id: string,
    state: PasswordResetDeliveryTerminalState,
  ): Promise<void> {
    await this.manager
      .getRepository(PasswordResetDeliveryIntentEntity)
      .update(
        { id, state: 'pending' },
        { state, updatedAt: () => 'greatest(created_at, clock_timestamp())' },
      );
  }
}
