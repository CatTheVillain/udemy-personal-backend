import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'identity_password_reset_throttles' })
export class PasswordResetThrottleEntity {
  @PrimaryColumn({ type: 'uuid' })
  public id!: string;

  @Column({ name: 'key_hash', type: 'char', length: 64 })
  public keyHash!: string;

  @Column({ name: 'window_started_at', type: 'timestamptz' })
  public windowStartedAt!: Date;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  public expiresAt!: Date;

  @Column({ name: 'attempt_count', type: 'integer' })
  public attemptCount!: number;
}
