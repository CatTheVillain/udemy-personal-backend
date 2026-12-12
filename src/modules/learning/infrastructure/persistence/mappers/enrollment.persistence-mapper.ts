import { CapturedAcquisitionPersistenceUnavailableError } from '../../../application/contracts/captured-acquisition.contracts';
import type { LockedActorEnrollment } from '../../../application/contracts/enrollment.contracts';
import type {
  LockedReviewEnrollment,
  ReviewEnrollmentCandidate,
} from '../../../application/contracts/learner-review.contracts';
import type { ActorEnrollmentHistoryItem } from '../../../application/contracts/my-learning.contracts';
import type { Enrollment } from '../../../domain/enrollment';
import { EnrollmentEntity } from '../entities/enrollment.entity';

export class EnrollmentPersistenceMapper {
  public toDomain(row: EnrollmentEntity): Enrollment {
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

  public toRow(enrollment: Enrollment): EnrollmentEntity {
    const row = new EnrollmentEntity();
    row.enrollmentId = enrollment.enrollmentId;
    row.acquisitionId = enrollment.acquisitionId;
    row.learnerId = enrollment.learnerId;
    row.courseId = enrollment.courseId;
    row.acquiredCourseRevisionId = enrollment.acquiredCourseRevisionId;
    row.capturedOrderId = enrollment.capturedOrderId;
    row.capturedAttemptReservationId = enrollment.capturedAttemptReservationId;
    row.capturedAt = new Date(enrollment.capturedAt);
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

  public toLockedActorEnrollment(row: EnrollmentEntity): LockedActorEnrollment {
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
