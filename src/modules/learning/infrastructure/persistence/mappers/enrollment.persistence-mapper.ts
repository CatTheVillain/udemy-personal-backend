import { CapturedAcquisitionPersistenceUnavailableError } from '../../../application/contracts/captured-acquisition.contracts';
import type {
  CreateDirectFreeEnrollmentInput,
  DirectFreeEnrollmentTarget,
} from '../../../application/contracts/direct-free-acquisition.contracts';
import type { LockedActorEnrollment } from '../../../application/contracts/enrollment.contracts';
import type {
  LockedReviewEnrollment,
  ReviewEnrollmentCandidate,
} from '../../../application/contracts/learner-review.contracts';
import type {
  ActorEnrollmentHistoryItem,
  ActorEnrollmentOrganizationHistoryItem,
} from '../../../application/contracts/my-learning.contracts';
import type { Enrollment } from '../../../domain/enrollment';
import type { EnrollmentOrganizationState, EnrollmentStatus } from '../../../domain/learning.types';
import type { Nullable } from '#shared/types/absence.types';
import { EnrollmentEntity } from '../entities/enrollment.entity';
import { ORGANIZATION_VERSION_PATTERN } from '../../../application/contracts/learning-organization.contracts';

export interface LockedActorEnrollmentRow {
  readonly learnerId: string;
  readonly enrollmentId: string;
  readonly courseId: string;
  readonly acquiredCourseRevisionId: string;
  readonly status: EnrollmentStatus;
}

export class EnrollmentPersistenceMapper {
  public toDirectFreeRow(input: CreateDirectFreeEnrollmentInput): EnrollmentEntity {
    const row = new EnrollmentEntity();
    row.learnerId = input.learnerId;
    row.courseId = input.courseId;
    row.acquiredCourseRevisionId = input.acquiredCourseRevisionId;
    row.directFreeOriginKey = input.idempotencyKey;
    row.capturedOrderId = null;
    row.capturedAttemptReservationId = null;
    row.capturedAt = null;
    row.status = 'ACTIVE';
    row.revocationSourceOrderId = null;
    row.revocationSourceEventId = null;
    row.revokedAt = null;
    return row;
  }

  public toDirectFreeTarget(row: EnrollmentEntity): DirectFreeEnrollmentTarget {
    return {
      learnerId: row.learnerId,
      courseId: row.courseId,
      acquiredCourseRevisionId: row.acquiredCourseRevisionId,
      enrollmentId: row.enrollmentId,
      status: row.status,
      directFreeOriginKey: row.directFreeOriginKey,
    };
  }

  public toPaidDomain(row: EnrollmentEntity): Enrollment {
    if (
      row.directFreeOriginKey !== null ||
      row.capturedOrderId === null ||
      row.capturedAttemptReservationId === null ||
      row.capturedAt === null
    ) {
      throw new CapturedAcquisitionPersistenceUnavailableError();
    }
    try {
      return {
        enrollmentId: row.enrollmentId,
        acquisitionId: row.acquisitionId,
        learnerId: row.learnerId,
        courseId: row.courseId,
        acquiredCourseRevisionId: row.acquiredCourseRevisionId,
        capturedOrderId: row.capturedOrderId,
        capturedAttemptReservationId: row.capturedAttemptReservationId,
        capturedAt: row.capturedAt.toISOString(),
        status: row.status,
        revocationSourceOrderId: row.revocationSourceOrderId,
        revocationSourceEventId: row.revocationSourceEventId,
        revokedAt: row.revokedAt?.toISOString() ?? null,
        updatedAt: row.updatedAt.toISOString(),
      };
    } catch {
      throw new CapturedAcquisitionPersistenceUnavailableError();
    }
  }

  public toPaidRow(enrollment: Enrollment): EnrollmentEntity {
    const row = new EnrollmentEntity();
    row.enrollmentId = enrollment.enrollmentId;
    row.acquisitionId = enrollment.acquisitionId;
    row.learnerId = enrollment.learnerId;
    row.courseId = enrollment.courseId;
    row.acquiredCourseRevisionId = enrollment.acquiredCourseRevisionId;
    row.capturedOrderId = enrollment.capturedOrderId;
    row.capturedAttemptReservationId = enrollment.capturedAttemptReservationId;
    row.capturedAt = new Date(enrollment.capturedAt);
    row.directFreeOriginKey = null;
    row.status = enrollment.status;
    row.revocationSourceOrderId = enrollment.revocationSourceOrderId;
    row.revocationSourceEventId = enrollment.revocationSourceEventId;
    row.revokedAt = enrollment.revokedAt === null ? null : new Date(enrollment.revokedAt);
    row.updatedAt = new Date(enrollment.updatedAt);
    if (
      !Number.isFinite(row.capturedAt.getTime()) ||
      row.capturedAt.toISOString() !== enrollment.capturedAt
    ) {
      throw new CapturedAcquisitionPersistenceUnavailableError();
    }
    return row;
  }

  public toLockedActorEnrollment(row: LockedActorEnrollmentRow): LockedActorEnrollment {
    return {
      actorId: row.learnerId,
      enrollmentTarget: row.enrollmentId,
      courseId: row.courseId,
      acquiredCourseRevisionId: row.acquiredCourseRevisionId,
      status: row.status,
    };
  }

  public toHistory(row: EnrollmentEntity): ActorEnrollmentHistoryItem {
    return {
      ...this.toLockedActorEnrollment(row),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  public toOrganizationHistory(row: EnrollmentEntity): ActorEnrollmentOrganizationHistoryItem {
    return {
      ...this.toHistory(row),
      organizationState: organizationState(row.archivedAt),
      archivedAt: row.archivedAt?.toISOString() ?? null,
      organizationVersion: canonicalOrganizationVersion(row.organizationVersion),
    };
  }

  public toReviewCandidate(row: EnrollmentEntity): ReviewEnrollmentCandidate {
    return {
      enrollmentId: row.enrollmentId,
      acquiredCourseRevisionId: row.acquiredCourseRevisionId,
    };
  }

  public toLockedReviewEnrollment(row: EnrollmentEntity): LockedReviewEnrollment {
    return {
      ...this.toReviewCandidate(row),
      learnerId: row.learnerId,
      courseId: row.courseId,
      status: row.status,
    };
  }
}

function organizationState(archivedAt: Nullable<Date>): EnrollmentOrganizationState {
  return archivedAt === null ? 'ACTIVE' : 'ARCHIVED';
}

function canonicalOrganizationVersion(value: string): string {
  if (!ORGANIZATION_VERSION_PATTERN.test(value)) {
    throw new CapturedAcquisitionPersistenceUnavailableError();
  }
  return value;
}
