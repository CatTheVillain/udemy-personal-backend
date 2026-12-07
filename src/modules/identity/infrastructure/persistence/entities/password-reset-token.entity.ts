import { Column, Entity, PrimaryColumn } from 'typeorm';
import type { Nullable } from '#shared/types/absence.types';

@Entity({ name: 'identity_password_reset_tokens' })
export class PasswordResetTokenEntity {
  @PrimaryColumn({ type: 'uuid' })
  public id!: string;

  @Column({ name: 'user_id', type: 'uuid' })
  public userId!: string;

  @Column({ name: 'token_hash', type: 'char', length: 64 })
  public tokenHash!: string;

  @Column({ name: 'issued_at', type: 'timestamptz' })
  public issuedAt!: Date;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  public expiresAt!: Date;

  @Column({ name: 'revoked_at', type: 'timestamptz', nullable: true })
  public revokedAt!: Nullable<Date>;

  @Column({ name: 'consumed_at', type: 'timestamptz', nullable: true })
  public consumedAt!: Nullable<Date>;
}
