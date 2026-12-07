import type { Nullable } from '#shared/types/absence.types';
import { ThrottleWindowInput } from '../../../domain/identity.types';
import {
  PasswordResetDeliveryIntent,
  PasswordResetDeliveryTerminalState,
  PasswordResetToken,
  PasswordResetTokenOwner,
} from '../../../domain/password-recovery.types';

export interface PasswordResetTokenRepositoryPort {
  insert(token: PasswordResetToken): Promise<void>;
  findOwnerByHash(tokenHash: string): Promise<Nullable<PasswordResetTokenOwner>>;
  lockById(id: string): Promise<boolean>;
  consumeLocked(id: string): Promise<boolean>;
  revokeActiveByUserId(userId: string): Promise<readonly string[]>;
  pruneExpired(): Promise<void>;
}

export interface PasswordResetDeliveryIntentRepositoryPort {
  insert(intent: PasswordResetDeliveryIntent): Promise<void>;
  /** Supersedes pending or unknown delivery for the tokens revoked by reissue. */
  supersedeUnconfirmed(resetTokenIds: readonly string[]): Promise<void>;
  acknowledgePending(id: string, state: PasswordResetDeliveryTerminalState): Promise<void>;
}

export interface PasswordResetThrottleRepositoryPort {
  consumeAttempt(input: ThrottleWindowInput): Promise<boolean>;
}
