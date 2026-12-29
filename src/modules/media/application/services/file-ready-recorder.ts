import { isUuid } from '#shared/validation/uuid.validation';

import type {
  MediaRecordFileReady,
  MediaRecordFileReadyResult,
} from '../contracts/media-immutable-content.contracts';
import type { MediaContentTransaction } from '../interfaces/media-immutable-content.persistence';

/** Receives only a durable receipt handle from the private finalizer boundary. */
export class FileReadyRecorder {
  public constructor(private readonly transaction: MediaContentTransaction) {}

  public async recordReady(input: MediaRecordFileReady): Promise<MediaRecordFileReadyResult> {
    // The lesson lock, receipt consumption and readiness transition must name the same request.
    const request: MediaRecordFileReady = {
      generationId: input.generationId,
      finalizeReceiptId: input.finalizeReceiptId,
    };
    if (!isUuid(request.generationId) || !isUuid(request.finalizeReceiptId))
      return { kind: 'NOT_VERIFIED' };
    try {
      return await this.transaction.run<MediaRecordFileReadyResult>(
        async ({ finalization, generations, presentation }) => {
          // The immutable key locates the lesson lock. Re-read the generation under that lock.
          const hint = await generations.findReadiness(request.generationId);
          if (hint === null) return { kind: 'NOT_VERIFIED' };
          const pointer = await presentation.lock(hint.lesson);
          // Recovery holds this session when its probe foreign key locks the generation.
          await finalization.lockUploadSession(request.generationId);
          const generation = await generations.lockReadiness(request.generationId);
          if (generation === null || generation.reference.kind === 'TEXT')
            return { kind: 'STALE_OR_CONFLICT' };

          if (generation.state === 'READY') {
            return generation.isReady &&
              generation.readyReceiptId === request.finalizeReceiptId.toLowerCase()
              ? { kind: 'REPLAY', reference: generation.reference }
              : { kind: 'STALE_OR_CONFLICT' };
          }
          if (
            generation.state !== 'PENDING' ||
            generation.expectedContentVersion !== pointer.contentVersion
          )
            return { kind: 'STALE_OR_CONFLICT' };

          const evidence = await finalization.lockEvidence(request);
          if (evidence === null || !evidence.verified) return { kind: 'NOT_VERIFIED' };
          if (!evidence.exact) return { kind: 'MISMATCH' };
          if (
            !evidence.currentFence ||
            !evidence.eligible ||
            !(await finalization.consumeCurrentEvidence(request))
          )
            return { kind: 'STALE_OR_CONFLICT' };

          // A write or commit failure rolls back receipt consumption and readiness together.
          await finalization.completeEffect(request.generationId, evidence);
          await generations.markReady(request);
          return { kind: 'RECORDED', reference: generation.reference };
        },
      );
    } catch {
      return { kind: 'UNAVAILABLE' };
    }
  }
}
