import type { Nullable } from '#shared/types/absence.types';
import { isUuid } from '#shared/validation/uuid.validation';

import type { MediaReservationFailureKind } from '../contracts/media-immutable-content.contracts';
import type {
  MediaStartCandidate,
  StartInstructorLessonContentCommand,
  StartInstructorLessonContentResult,
} from '../contracts/media-start-admission.contracts';
import type {
  MediaStartAdmissionScope,
  MediaStartAdmissionTransactionPort,
} from '../interfaces/media-start-admission-transaction.port';

/** Authorizes and reserves exact draft content before any private FILE continuation may begin. */
export class StartInstructorLessonContent {
  public constructor(private readonly transaction: MediaStartAdmissionTransactionPort) {}

  public async start(
    input: StartInstructorLessonContentCommand,
  ): Promise<StartInstructorLessonContentResult> {
    const { actor, selector } = input;
    if (
      !isUuid(actor.actorId) ||
      !isUuid(selector.courseId) ||
      !isUuid(selector.targetRevisionId) ||
      !isUuid(selector.stableLessonId)
    )
      return { kind: 'INVALID' };

    const candidate = captureCandidate(input.candidate);
    if (candidate === null) return { kind: 'INVALID' };

    // Capture one command before the first await so authorization and reservation use the same input.
    const command: StartInstructorLessonContentCommand = {
      actor: { actorId: actor.actorId.toLowerCase() },
      selector: {
        courseId: selector.courseId.toLowerCase(),
        targetRevisionId: selector.targetRevisionId.toLowerCase(),
        stableLessonId: selector.stableLessonId.toLowerCase(),
      },
      candidate,
    };

    try {
      return await this.transaction.run((scope) => this.admit(scope, command));
    } catch {
      return { kind: 'UNAVAILABLE' };
    }
  }

  private async admit(
    scope: MediaStartAdmissionScope,
    { actor: { actorId }, selector, candidate }: StartInstructorLessonContentCommand,
  ): Promise<StartInstructorLessonContentResult> {
    if (!(await scope.catalog.hasOwnerHint({ actorId, courseId: selector.courseId }))) {
      return { kind: 'DENIED' };
    }

    // First-pointer CAS can acquire Course's FK lock only after taking this same advisory key.
    await scope.lockLesson(selector);
    if (!(await scope.hasCurrentInstructorGrant(actorId))) return { kind: 'DENIED' };

    const checked = await scope.catalog.lockAndReadSelectedDraftLesson({
      actorId,
      selector,
      requestedKind: candidate.kind === 'FILE' ? candidate.reservation.kind : 'TEXT',
    });
    if (checked.kind === 'DENIED') return { kind: 'DENIED' };

    const {
      ownerId,
      contentKind,
      courseId,
      courseRevisionId,
      stableLessonId,
      contentProvenanceId,
    } = checked.facts;
    const reservation = scope.reservationFor({
      actorId,
      ownerId,
      contentKind,
      association: { courseId, courseRevisionId, stableLessonId, contentProvenanceId },
    });
    if (candidate.kind === 'FILE') {
      const result = await reservation.reserveFile(candidate.reservation);
      if (result.kind === 'CREATED' || result.kind === 'REPLAY')
        return { kind: 'FILE', reservation: result };
      return reservationFailure(result.kind);
    }
    const result = await reservation.reserveText(candidate.reservation);
    if (result.kind === 'CREATED' || result.kind === 'REPLAY')
      return { kind: 'TEXT', reservation: result };
    return reservationFailure(result.kind);
  }
}

function captureCandidate(candidate: MediaStartCandidate): Nullable<MediaStartCandidate> {
  if (candidate.kind === 'TEXT') {
    return { kind: 'TEXT', reservation: { ...candidate.reservation } };
  }
  if (
    candidate.kind !== 'FILE' ||
    (candidate.reservation.kind !== 'VIDEO' && candidate.reservation.kind !== 'PDF')
  ) {
    return null;
  }
  const { expiresAt } = candidate.reservation;
  return {
    kind: 'FILE',
    reservation: {
      ...candidate.reservation,
      expiresAt: expiresAt instanceof Date ? new Date(expiresAt.getTime()) : expiresAt,
    },
  };
}

function reservationFailure(kind: MediaReservationFailureKind): StartInstructorLessonContentResult {
  if (kind === 'UNAVAILABLE') throw new Error('Media START reservation unavailable.');
  return { kind };
}
