import {
  CatalogLearningCourseLockUnavailableError,
  CatalogLearningCourseMissingError,
} from '../../../catalog/application/contracts/catalog-learning-course-lock.contracts';
import type { CatalogLearningCourseLockPort } from '../../../catalog/application/interfaces/catalog-learning-course-lock.port';
import type { Enrollment } from '../../domain/enrollment';
import { AcquisitionBindingConflict } from '../../domain/learning.errors';
import {
  CapturedAcquisitionPersistenceUnavailableError,
  type GrantCapturedAcquisitionInput,
  type GrantCapturedAcquisitionResult,
} from '../contracts/captured-acquisition.contracts';
import type { EnrollmentRepository } from '../interfaces/enrollment.repository';
import type { LearningCapturedAcquisitionPort } from '../interfaces/learning-captured-acquisition.port';

export interface GrantCapturedAcquisitionConstructorInput {
  readonly enrollmentRepository: EnrollmentRepository;
  readonly courseLock: CatalogLearningCourseLockPort;
}

export class GrantCapturedAcquisition implements LearningCapturedAcquisitionPort {
  public constructor(private readonly dependencies: GrantCapturedAcquisitionConstructorInput) {}

  public async grantCapturedAcquisition(
    input: GrantCapturedAcquisitionInput,
  ): Promise<GrantCapturedAcquisitionResult> {
    try {
      return await this.grant(input);
    } catch (error: unknown) {
      if (
        error instanceof AcquisitionBindingConflict ||
        error instanceof CatalogLearningCourseMissingError ||
        error instanceof CatalogLearningCourseLockUnavailableError ||
        error instanceof CapturedAcquisitionPersistenceUnavailableError
      ) {
        throw error;
      }
      throw new CapturedAcquisitionPersistenceUnavailableError();
    }
  }

  private async grant(
    input: GrantCapturedAcquisitionInput,
  ): Promise<GrantCapturedAcquisitionResult> {
    const { enrollmentRepository, courseLock } = this.dependencies;
    const target = { acquisitionId: input.acquisitionId };
    const previous = await enrollmentRepository.findByAcquisitionId(target);
    if (previous.enrollment !== null) requireSameBinding(previous.enrollment, input);

    const lockedCourse = await courseLock.lock({ courseId: input.courseId });
    if (lockedCourse.courseId !== input.courseId.toLowerCase()) {
      throw new CapturedAcquisitionPersistenceUnavailableError();
    }
    if (previous.enrollment !== null) return this.replay(input);

    // Read without locking first: a concurrent binding may belong to a different Course.
    const concurrent = await enrollmentRepository.findByAcquisitionId(target);
    if (concurrent.enrollment !== null) {
      requireSameBinding(concurrent.enrollment, input);
      return this.replay(input);
    }
    const insertion = await enrollmentRepository.insertActiveIfAbsent(input);
    if (insertion.kind === 'INSERTED') {
      if (!sameBinding(insertion.enrollment, input) || insertion.enrollment.status !== 'ACTIVE') {
        throw new CapturedAcquisitionPersistenceUnavailableError();
      }
      return { enrollmentId: insertion.enrollment.enrollmentId, outcome: 'CREATED' };
    }

    const collision = await enrollmentRepository.findByAcquisitionId(target);
    if (collision.enrollment === null) throw new CapturedAcquisitionPersistenceUnavailableError();
    requireSameBinding(collision.enrollment, input);
    return this.replay(input);
  }

  private async replay(
    input: GrantCapturedAcquisitionInput,
  ): Promise<GrantCapturedAcquisitionResult> {
    const { enrollment } = await this.dependencies.enrollmentRepository.lockByAcquisitionId({
      acquisitionId: input.acquisitionId,
    });
    if (enrollment === null || !sameBinding(enrollment, input)) {
      throw new CapturedAcquisitionPersistenceUnavailableError();
    }
    switch (enrollment.status) {
      case 'ACTIVE':
        return { enrollmentId: enrollment.enrollmentId, outcome: 'IDEMPOTENT_REPLAY' };
      case 'REVOKED':
        return { enrollmentId: enrollment.enrollmentId, outcome: 'ALREADY_REVOKED' };
      default:
        throw new CapturedAcquisitionPersistenceUnavailableError();
    }
  }
}

function requireSameBinding(enrollment: Enrollment, input: GrantCapturedAcquisitionInput): void {
  if (!sameBinding(enrollment, input)) throw new AcquisitionBindingConflict();
}

function sameBinding(enrollment: Enrollment, input: GrantCapturedAcquisitionInput): boolean {
  return (
    enrollment.acquisitionId === input.acquisitionId.toLowerCase() &&
    enrollment.learnerId === input.learnerId.toLowerCase() &&
    enrollment.courseId === input.courseId.toLowerCase() &&
    enrollment.acquiredCourseRevisionId === input.acquiredCourseRevisionId.toLowerCase() &&
    enrollment.capturedOrderId === input.capturedOrderId.toLowerCase() &&
    enrollment.capturedAttemptReservationId === input.capturedAttemptReservationId.toLowerCase() &&
    enrollment.capturedAt === input.capturedAt
  );
}
