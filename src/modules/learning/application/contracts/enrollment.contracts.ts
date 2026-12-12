import type { Nullable } from '#shared/types/absence.types';
import type { Enrollment, EnrollmentBinding } from '../../domain/enrollment';
import type { EnrollmentStatus } from '../../domain/learning.types';

export interface FindActorEnrollmentTargetHintInput {
  readonly actorId: string;
  readonly enrollmentTarget: string;
}

export interface ActorEnrollmentTargetHint {
  readonly courseId: string;
  readonly acquiredCourseRevisionId: string;
}

export interface FindActorEnrollmentTargetHintResult {
  readonly hint: Nullable<ActorEnrollmentTargetHint>;
}

export interface ActorEnrollmentHintReader {
  findActorOwnedHint(
    input: FindActorEnrollmentTargetHintInput,
  ): Promise<FindActorEnrollmentTargetHintResult>;
}

export interface LockedActorEnrollment extends ActorEnrollmentTargetHint {
  readonly actorId: string;
  readonly enrollmentTarget: string;
  readonly status: EnrollmentStatus;
}

export type LockActorEnrollmentForMediaInput = FindActorEnrollmentTargetHintInput;

export interface LockActorEnrollmentForMediaResult {
  readonly enrollment: Nullable<LockedActorEnrollment>;
}

export interface FindEnrollmentByAcquisitionIdInput {
  readonly acquisitionId: string;
}

export interface FindEnrollmentByAcquisitionIdResult {
  readonly enrollment: Nullable<Enrollment>;
}

export type LockEnrollmentByAcquisitionIdInput = FindEnrollmentByAcquisitionIdInput;

export type LockEnrollmentByAcquisitionIdResult = FindEnrollmentByAcquisitionIdResult;

export type InsertActiveEnrollmentIfAbsentInput = EnrollmentBinding;

export type InsertActiveEnrollmentIfAbsentResult =
  { readonly kind: 'INSERTED'; readonly enrollment: Enrollment } | { readonly kind: 'CONFLICT' };
