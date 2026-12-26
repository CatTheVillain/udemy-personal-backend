export const PASSWORD_RESET_DELIVERY_PORT = Symbol('PasswordResetDeliveryPort');

export interface PasswordResetDelivery {
  readonly intentId: string;
  readonly userId: string;
  readonly recipient: string;
  readonly rawToken: string;
  readonly expiresAt: Date;
}

export type PasswordResetDeliveryResult = 'acknowledged' | 'unavailable' | 'unknown';

export interface PasswordResetDeliveryPort {
  /** Receives a transient token after commit. Timeout or lost acknowledgement is unknown. */
  deliver(delivery: PasswordResetDelivery): Promise<PasswordResetDeliveryResult>;
}
