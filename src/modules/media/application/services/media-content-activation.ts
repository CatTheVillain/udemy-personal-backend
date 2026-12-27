import { isUuid } from '#shared/validation/uuid.validation';

import type {
  MediaActivateContent,
  MediaActivateContentResult,
} from '../contracts/media-immutable-content.contracts';
import {
  isMediaContentKind,
  isMediaContentVersion,
  isMediaLessonAssociation,
} from '../contracts/media-immutable-content.validation';
import type { MediaContentTransaction } from '../interfaces/media-immutable-content.persistence';

export class MediaContentActivation {
  public constructor(private readonly transaction: MediaContentTransaction) {}

  public async activate(input: MediaActivateContent): Promise<MediaActivateContentResult> {
    const { association, contentKind, contentRef, expectedContentVersion } = input;
    // Snapshot the exact lesson and expected version before any database lock can suspend the caller.
    const request: MediaActivateContent = {
      association: {
        courseId: association.courseId,
        courseRevisionId: association.courseRevisionId,
        stableLessonId: association.stableLessonId,
        contentProvenanceId: association.contentProvenanceId,
      },
      contentKind,
      contentRef,
      expectedContentVersion,
    };
    if (
      !isMediaLessonAssociation(request.association) ||
      !isMediaContentKind(request.contentKind) ||
      !isUuid(request.contentRef) ||
      !isMediaContentVersion(request.expectedContentVersion)
    )
      return { kind: 'INVALID' };

    try {
      return await this.transaction.run<MediaActivateContentResult>(
        async ({ generations, presentation }) => {
          const pointer = await presentation.lock(request.association);
          if (
            pointer.contentVersion !== request.expectedContentVersion ||
            pointer.contentVersion === Number.MAX_SAFE_INTEGER
          )
            return { kind: 'CONFLICT' };

          const target = await generations.lockActivation(request);
          if (target === null) return { kind: 'DENIED' };
          if (!target.isReady) return { kind: 'NOT_READY' };

          // The version stays in the SQL predicate, including the first successful insertion.
          const result = await presentation.compareAndSet(request);
          if (!result?.activeRef) return { kind: 'CONFLICT' };
          return {
            kind: 'ACTIVATED',
            activeRef: result.activeRef,
            contentVersion: result.contentVersion,
          };
        },
      );
    } catch {
      return { kind: 'UNAVAILABLE' };
    }
  }
}
