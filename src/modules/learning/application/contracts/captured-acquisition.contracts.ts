import type { EnrollmentBinding } from '../../domain/enrollment';

export type GrantCapturedAcquisitionInput = EnrollmentBinding;

export type GrantCapturedAcquisitionOutcome = 'CREATED' | 'IDEMPOTENT_REPLAY' | 'ALREADY_REVOKED';

export interface GrantCapturedAcquisitionResult {
  readonly enrollmentId: string;
  readonly outcome: GrantCapturedAcquisitionOutcome;
}

/** The locked acquisition cannot be reconciled with its persisted binding. */
export class CapturedAcquisitionPersistenceUnavailableError extends Error {
  public readonly code = 'captured_acquisition_persistence_unavailable';

  public constructor() {
    super('Captured acquisition persistence is unavailable.');
    this.name = 'CapturedAcquisitionPersistenceUnavailableError';
  }
}
