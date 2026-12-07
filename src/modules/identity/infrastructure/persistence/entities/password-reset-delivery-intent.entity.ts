import { Column, Entity, PrimaryColumn } from 'typeorm';

import { PasswordResetDeliveryState } from '../../../domain/password-recovery.types';

@Entity({ name: 'identity_password_reset_delivery_intents' })
export class PasswordResetDeliveryIntentEntity {
  @PrimaryColumn({ type: 'uuid' })
  public id!: string;

  @Column({ name: 'reset_token_id', type: 'uuid' })
  public resetTokenId!: string;

  @Column({ type: 'varchar', length: 16 })
  public state!: PasswordResetDeliveryState;

  @Column({ name: 'created_at', type: 'timestamptz' })
  public createdAt!: Date;

  @Column({ name: 'updated_at', type: 'timestamptz' })
  public updatedAt!: Date;
}
