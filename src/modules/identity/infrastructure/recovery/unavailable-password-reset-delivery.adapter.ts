import {
  PasswordResetDeliveryPort,
  PasswordResetDeliveryResult,
} from '../../application/recovery/contracts/password-reset-delivery.contracts';

/** Default binding for deployments without a user-accessible recovery channel. */
export class UnavailablePasswordResetDeliveryAdapter implements PasswordResetDeliveryPort {
  public async deliver(): Promise<PasswordResetDeliveryResult> {
    return 'unavailable';
  }
}
