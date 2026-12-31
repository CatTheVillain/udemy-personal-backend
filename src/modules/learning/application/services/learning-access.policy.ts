import type { Nullable } from '#shared/types/absence.types';
import type { CatalogLearningSnapshotBinding } from '../../../catalog/application/contracts/catalog-learning-snapshot.contracts';
import type { CatalogSelectedMinorExactBinding } from '../../../catalog/application/contracts/catalog-selected-minor-readiness.contracts';
import type { CatalogLearningScopedPorts } from '../../../catalog/application/interfaces/catalog-learning-scoped-ports';
import type { CatalogLearningSnapshotPort } from '../../../catalog/application/interfaces/catalog-learning-snapshot.port';
import type {
  ActorEnrollmentTargetHint,
  LockedActorEnrollment,
} from '../contracts/enrollment.contracts';
import {
  LearnerReviewUnavailableError,
  type LearningCourseReviewAuthorizationInput,
  type LearningCourseReviewAuthorizationPorts,
  type ResolveCourseReviewAuthorizationResult,
} from '../contracts/learner-review.contracts';
import type {
  LearningAccessAuthorized,
  LearningAccessDenied,
  LearningLessonTargetInput,
  LearningTargetInput,
  ResolveLearningAccessResult,
} from '../contracts/learning-access.contracts';
import {
  LearningMediaAccessUnavailableError,
  type LearningCatalogMediaReadAdapter,
  type LearningCatalogMediaReadResult,
  type LearningSelectedMinorReadinessBranch,
  type ResolveLearningMediaAccessInput,
  type ResolveLearningMediaAccessResult,
} from '../contracts/learning-media-access.contracts';
import type { EnrollmentRepository } from '../interfaces/enrollment.repository';

export interface LearningAccessPolicyConstructorInput {
  readonly enrollmentRepository: EnrollmentRepository;
  readonly catalogScopedPorts: CatalogLearningScopedPorts;
  readonly mediaRead: LearningCatalogMediaReadAdapter;
  readonly selectedMinorReadiness: LearningSelectedMinorReadinessBranch;
}

/** Resolves curriculum, progress, media and private review access against locked Catalog facts. */
export class LearningAccessPolicy {
  public constructor(private readonly dependencies: LearningAccessPolicyConstructorInput) {}

  /** Authorizes one course-wide review before the caller can access its private row. */
  public static async resolveCourseReview(
    input: LearningCourseReviewAuthorizationInput,
    ports: LearningCourseReviewAuthorizationPorts,
  ): Promise<ResolveCourseReviewAuthorizationResult> {
    const learnerId = input.actorId.toLowerCase();
    const courseId = input.courseId.toLowerCase();
    const course = await ports.courseLock.lock({ courseId });
    if (course.courseId !== courseId) throw new LearnerReviewUnavailableError();
    if (course.courseOwnerId === learnerId) {
      return { kind: 'DENIED', code: 'self_review_forbidden' };
    }

    const candidates = await ports.enrollmentRepository.findActiveReviewCandidates({
      courseId,
      learnerId,
    });
    for (const candidate of candidates) {
      const snapshot = await ports.snapshot.resolve({
        actorId: learnerId,
        courseId,
        acquiredCourseRevisionId: candidate.acquiredCourseRevisionId,
      });
      // Revoke can commit while Catalog is resolving the candidate. Judge the facts only
      // after the exact Enrollment is still ACTIVE and bound to the same acquired revision.
      const enrollment = await ports.enrollmentRepository.lockReviewEnrollment({
        enrollmentId: candidate.enrollmentId,
        courseId,
        learnerId,
      });
      if (
        enrollment === null ||
        enrollment.status !== 'ACTIVE' ||
        enrollment.enrollmentId !== candidate.enrollmentId ||
        enrollment.learnerId !== learnerId ||
        enrollment.courseId !== courseId ||
        enrollment.acquiredCourseRevisionId !== candidate.acquiredCourseRevisionId
      ) {
        continue;
      }

      if (
        snapshot === null ||
        snapshot.courseId !== courseId ||
        snapshot.courseOwnerId !== course.courseOwnerId ||
        snapshot.acquiredCourseRevisionId !== enrollment.acquiredCourseRevisionId
      ) {
        throw new LearnerReviewUnavailableError();
      }
      switch (snapshot.restriction.scope) {
        case 'NONE':
          return {
            kind: 'AUTHORIZED',
            courseId,
            learnerId,
            selectedEnrollmentId: enrollment.enrollmentId,
            acquiredCourseRevisionId: enrollment.acquiredCourseRevisionId,
          };
        case 'WHOLE_COURSE':
        case 'AFFECTED_LESSONS':
          return { kind: 'DENIED', code: 'learning_review_not_allowed' };
        default:
          throw new LearnerReviewUnavailableError();
      }
    }

    return { kind: 'DENIED', code: 'learning_review_not_allowed' };
  }

  public static async resolveTarget(
    input: LearningTargetInput,
    hint: ActorEnrollmentTargetHint,
    catalog: CatalogLearningSnapshotPort,
    enrollments: EnrollmentRepository,
  ): Promise<ResolveLearningAccessResult> {
    // Catalog takes the canonical Course lock before Learning locks the Enrollment.
    const snapshot = await catalog.resolve({
      actorId: input.actorId,
      courseId: hint.courseId,
      acquiredCourseRevisionId: hint.acquiredCourseRevisionId,
    });
    if (
      snapshot === null ||
      snapshot.courseId !== hint.courseId ||
      snapshot.acquiredCourseRevisionId !== hint.acquiredCourseRevisionId
    ) {
      return { kind: 'DENIED', denial: 'TARGET_HIDDEN' };
    }
    const { enrollment } = await enrollments.lockActorEnrollmentForMedia({
      actorId: input.actorId,
      enrollmentTarget: input.enrollmentTarget,
    });
    if (enrollment === null || !LearningAccessPolicy.isOwnedActive(input, hint, enrollment)) {
      return { kind: 'DENIED', denial: 'TARGET_HIDDEN' };
    }
    if (snapshot.restriction.scope === 'WHOLE_COURSE') {
      return { kind: 'DENIED', denial: 'RESTRICTION_DENIED' };
    }
    return { kind: 'AUTHORIZED', snapshot, enrollment };
  }

  public static isOwnedActive(
    input: LearningTargetInput,
    hint: ActorEnrollmentTargetHint,
    enrollment: LockedActorEnrollment,
  ): boolean {
    return enrollment.status === 'ACTIVE' && this.matchesOwnedEnrollment(input, hint, enrollment);
  }

  public static matchesOwnedEnrollment(
    input: LearningTargetInput,
    hint: ActorEnrollmentTargetHint,
    enrollment: LockedActorEnrollment,
  ): boolean {
    return (
      enrollment.actorId === input.actorId.toLowerCase() &&
      enrollment.enrollmentTarget === input.enrollmentTarget.toLowerCase() &&
      enrollment.courseId === hint.courseId &&
      enrollment.acquiredCourseRevisionId === hint.acquiredCourseRevisionId
    );
  }

  public static checkLesson(
    input: LearningLessonTargetInput,
    access: LearningAccessAuthorized,
  ): Nullable<LearningAccessDenied> {
    const stableLessonId = input.stableLessonId.toLowerCase();
    if (!access.snapshot.lessons.some((lesson) => lesson.stableLessonId === stableLessonId)) {
      return { kind: 'DENIED', denial: 'MEMBERSHIP_DENIED' };
    }
    return LearningAccessPolicy.isLessonRestricted(access.snapshot, stableLessonId)
      ? { kind: 'DENIED', denial: 'RESTRICTION_DENIED' }
      : null;
  }

  public static isLessonRestricted(
    snapshot: CatalogLearningSnapshotBinding,
    stableLessonId: string,
  ): boolean {
    return (
      snapshot.restriction.scope === 'WHOLE_COURSE' ||
      (snapshot.restriction.scope === 'AFFECTED_LESSONS' &&
        snapshot.restriction.affectedStableLessonIds.includes(stableLessonId))
    );
  }

  public async resolveMediaAccess(
    input: ResolveLearningMediaAccessInput,
    hint: ActorEnrollmentTargetHint,
  ): Promise<ResolveLearningMediaAccessResult> {
    const { catalogScopedPorts, enrollmentRepository, mediaRead, selectedMinorReadiness } =
      this.dependencies;
    const access = await LearningAccessPolicy.resolveTarget(
      input,
      hint,
      catalogScopedPorts.snapshot,
      enrollmentRepository,
    );
    if (access.kind === 'DENIED') return access;
    const denial = LearningAccessPolicy.checkLesson(input, access);
    if (denial !== null) return denial;

    const { enrollment, snapshot } = access;
    const stableLessonId = input.stableLessonId.toLowerCase();
    let preparedBinding: Nullable<CatalogSelectedMinorExactBinding> = null;
    if (snapshot.authorizedContentRevisionId !== enrollment.acquiredCourseRevisionId) {
      if (snapshot.authorizedContentKind !== 'MINOR') {
        throw new LearningMediaAccessUnavailableError();
      }
      const readiness = await selectedMinorReadiness.resolve({
        acquiredCourseRevisionId: enrollment.acquiredCourseRevisionId,
        effectiveCourseRevisionId: snapshot.authorizedContentRevisionId,
        stableLessonId,
      });
      if (readiness.kind === 'NOT_READY') {
        return { kind: 'DENIED', denial: 'BINDING_NOT_READY' };
      }
      if (
        readiness.kind !== 'READY' ||
        (readiness.expectedBinding?.kind !== 'FOUND' &&
          readiness.expectedBinding?.kind !== 'ABSENT')
      ) {
        throw new LearningMediaAccessUnavailableError();
      }
      preparedBinding = readiness.expectedBinding;
    }
    // The CMB request omits the version even when selected-MINOR preparation supplied a fact to verify.
    const binding = await mediaRead.resolveExact({
      catalogSnapshotId: snapshot.authorizedContentRevisionId,
      stableLessonId,
    });
    if (preparedBinding !== null && !matchesPreparedBinding(binding, preparedBinding)) {
      throw new LearningMediaAccessUnavailableError();
    }
    if (binding.kind === 'ABSENT') return { kind: 'DENIED', denial: 'BINDING_ABSENT' };
    if (binding.kind !== 'FOUND') throw new LearningMediaAccessUnavailableError();
    return {
      kind: 'AUTHORIZED',
      context: {
        enrollmentTarget: enrollment.enrollmentTarget,
        courseId: enrollment.courseId,
        acquiredCourseRevisionId: enrollment.acquiredCourseRevisionId,
        authorizedContentRevisionId: snapshot.authorizedContentRevisionId,
        stableLessonId,
        contentRef: binding.contentRef,
        lessonContentVersion: binding.lessonContentVersion,
        contentKind: binding.contentKind,
      },
    };
  }
}

function matchesPreparedBinding(
  binding: LearningCatalogMediaReadResult,
  prepared: CatalogSelectedMinorExactBinding,
): boolean {
  if (prepared.kind === 'ABSENT') return binding.kind === 'ABSENT';
  return (
    binding.kind === 'FOUND' &&
    binding.contentRef === prepared.contentRef &&
    binding.lessonContentVersion === prepared.lessonContentVersion &&
    binding.contentKind === prepared.contentKind
  );
}
