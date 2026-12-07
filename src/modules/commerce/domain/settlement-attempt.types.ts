import type { Nullable } from '#shared/types/absence.types';

import type { EntityVersion, UtcInstant, Uuid } from './commerce-receipt.types';

export type SettlementState = 'RESERVED' | 'CAPTURED' | 'RELEASED' | 'EXPIRED';

/** Settlement state and the original server-supplied expiry of one Order. */
export interface SettlementAttempt {
  readonly id: Uuid;
  readonly orderId: Uuid;
  readonly state: SettlementState;
  readonly expiresAt: UtcInstant;
  readonly capturedAt: Nullable<UtcInstant>;
  readonly releasedAt: Nullable<UtcInstant>;
  readonly expiredAt: Nullable<UtcInstant>;
  readonly version: EntityVersion;
}
