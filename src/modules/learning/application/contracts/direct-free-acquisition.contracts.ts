import type { EnrollmentStatus } from '../../domain/learning.types';
import type { Nullable } from '#shared/types/absence.types';

export type DirectFreeAcquisitionOutcome = 'CREATED' | 'ALREADY_ENROLLED';
export const DIRECT_FREE_ACQUISITION_OUTCOMES: readonly DirectFreeAcquisitionOutcome[] = [
  'CREATED',
  'ALREADY_ENROLLED',
];

export interface DirectFreeRequestKey {
  readonly learnerId: string;
  readonly idempotencyKey: string;
}

export interface AcquireDirectFreeCourseInput extends DirectFreeRequestKey {
  readonly courseId: string;
}

export interface DirectFreeEdition {
  readonly learnerId: string;
  readonly courseId: string;
  readonly acquiredCourseRevisionId: string;
}

export interface CreateDirectFreeEnrollmentInput extends DirectFreeEdition, DirectFreeRequestKey {}

export interface DirectFreeEnrollmentTarget extends DirectFreeEdition {
  readonly enrollmentId: string;
  readonly status: EnrollmentStatus;
  readonly directFreeOriginKey: Nullable<string>;
}

export interface DirectFreeTerminalRequest extends DirectFreeEdition, DirectFreeRequestKey {
  readonly enrollmentId: string;
  readonly outcome: DirectFreeAcquisitionOutcome;
}

export interface DirectFreeEnrollmentLookup {
  readonly learnerId: string;
  readonly enrollmentId: string;
}

export interface DirectFreeAcquisitionSuccess {
  readonly kind: 'SUCCESS';
  readonly replay: boolean;
  readonly terminal: DirectFreeTerminalRequest;
}

export type DirectFreeAcquisitionFailureKind =
  'NO_OFFER' | 'IDEMPOTENCY_CONFLICT' | 'TARGET_REVOKED' | 'UNAVAILABLE';

export interface DirectFreeAcquisitionFailure {
  readonly kind: DirectFreeAcquisitionFailureKind;
}

export type AcquireDirectFreeCourseResult =
  DirectFreeAcquisitionSuccess | DirectFreeAcquisitionFailure;

export class DirectFreeAcquisitionUnavailableError extends Error {
  public constructor() {
    super('Direct-free acquisition is temporarily unavailable.');
  }
}
