import type { Nullable } from '#shared/types/absence.types';

export interface RevokeAcquisitionAccessInput {
  readonly acquisitionId: string;
  readonly revokedAt: string;
  readonly sourceOrderId: string;
  readonly sourceEventId: string;
}

export type RevokeAcquisitionAccessOutcome =
  'REVOKED' | 'ALREADY_REVOKED' | 'NOT_FOUND' | 'ACQUISITION_REVOCATION_CONFLICT';

export interface RevokeAcquisitionAccessResult {
  readonly enrollmentId: Nullable<string>;
  readonly outcome: RevokeAcquisitionAccessOutcome;
}

export const REVOKE_ACQUISITION_ACCESS_PORT = Symbol('RevokeAcquisitionAccessPort');

/** Takes a closed trusted-caller payload at a single validated ingress. */
export interface RevokeAcquisitionAccessPort {
  revokeAcquisitionAccess(input: unknown): Promise<RevokeAcquisitionAccessResult>;
}

export class InvalidRevokeAcquisitionAccessInput extends Error {
  public constructor() {
    super('The acquisition revocation input is invalid.');
    this.name = 'InvalidRevokeAcquisitionAccessInput';
  }
}
