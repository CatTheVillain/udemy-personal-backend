import type { Nullable } from '#shared/types/absence.types';
import type { EnrollmentStatus } from './learning.types';

export interface EnrollmentBinding {
  readonly acquisitionId: string;
  readonly learnerId: string;
  readonly courseId: string;
  readonly acquiredCourseRevisionId: string;
  readonly capturedOrderId: string;
  readonly capturedAttemptReservationId: string;
  readonly capturedAt: string;
}

export interface Enrollment extends EnrollmentBinding {
  readonly enrollmentId: string;
  readonly status: EnrollmentStatus;
  readonly revocationSourceOrderId: Nullable<string>;
  readonly revocationSourceEventId: Nullable<string>;
  readonly revokedAt: Nullable<string>;
  readonly updatedAt: string;
}
