import type { Nullable } from '#shared/types/absence.types';

import type { EntityVersion, MinorUnit, UtcInstant, Uuid } from './commerce-receipt.types';
import type { SettlementState } from './settlement-attempt.types';

/** The held balance bound to one Order, attempt, account and original reserve receipt. */
export interface AttemptReservation {
  readonly id: Uuid;
  readonly attemptId: Uuid;
  readonly orderId: Uuid;
  readonly accountId: Uuid;
  readonly heldMinorUnits: MinorUnit;
  readonly state: SettlementState;
  readonly reservedAt: UtcInstant;
  readonly capturedAt: Nullable<UtcInstant>;
  readonly releasedAt: Nullable<UtcInstant>;
  readonly expiredAt: Nullable<UtcInstant>;
  readonly originReceiptId: Uuid;
  readonly version: EntityVersion;
}
