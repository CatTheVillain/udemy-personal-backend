import type { Nullable } from '#shared/types/absence.types';

export interface PasswordResetTokenOwner {
  readonly id: string;
  readonly userId: string;
}

export interface PasswordResetToken extends PasswordResetTokenOwner {
  readonly tokenHash: string;
  readonly issuedAt: Date;
  readonly expiresAt: Date;
  readonly revokedAt: Nullable<Date>;
  readonly consumedAt: Nullable<Date>;
}

export type PasswordResetDeliveryTerminalState = 'delivered' | 'unavailable' | 'unknown';

export type PasswordResetDeliveryState =
  'pending' | PasswordResetDeliveryTerminalState | 'superseded';

export interface PasswordResetDeliveryIntent {
  readonly id: string;
  readonly resetTokenId: string;
  readonly state: PasswordResetDeliveryState;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface PasswordResetThrottle {
  readonly id: string;
  readonly keyHash: string;
  readonly windowStartedAt: Date;
  readonly expiresAt: Date;
  readonly attemptCount: number;
}
