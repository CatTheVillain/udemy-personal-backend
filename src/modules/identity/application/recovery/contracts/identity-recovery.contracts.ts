import type { Optional } from '#shared/types/absence.types';
import type { PasswordResetDelivery } from './password-reset-delivery.contracts';

export interface PasswordResetRequest {
  readonly email: string;
  readonly origin: Optional<string>;
  readonly remoteAddress: Optional<string>;
}

export interface PasswordResetCompletion {
  readonly token: string;
  readonly newPassword: string;
  readonly origin: Optional<string>;
}

export type PasswordResetRequestOutcome = 'accepted' | 'forbidden';

export type PasswordResetCompletionOutcome = 'completed' | 'forbidden' | 'invalid_token';

export interface IssuedRecovery extends PasswordResetDelivery {
  readonly tokenId: string;
}
