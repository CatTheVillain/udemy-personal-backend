import type { Optional } from '#shared/types/absence.types';
import { PasswordResetDeliveryResult } from '../contracts/password-reset-delivery.contracts';
import { PASSWORD_RESET_DELIVERY_DEADLINE_MS } from '../policies/password-recovery.policy';

export async function awaitPasswordResetDelivery(
  result: Promise<PasswordResetDeliveryResult>,
): Promise<PasswordResetDeliveryResult> {
  let timer: Optional<NodeJS.Timeout>;
  const deadline = new Promise<PasswordResetDeliveryResult>((resolve) => {
    timer = setTimeout(() => resolve('unknown'), PASSWORD_RESET_DELIVERY_DEADLINE_MS);
  });
  try {
    return await Promise.race([result, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
