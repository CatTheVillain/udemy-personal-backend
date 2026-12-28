import type {
  MediaFileEffectRecoveryRequest,
  MediaFileEffectRecoveryResult,
  MediaFileEffectsConsumeResult,
  MediaFileEffectsDispatchReceipt,
  MediaFileEffectsEnqueueRequest,
  MediaFileEffectsEnqueueResult,
} from '../contracts/media-file-effects.contracts';
import type { MediaRecordFileReadyResult } from '../contracts/media-immutable-content.contracts';
import type { MediaFileEffectsRuntimePort } from '../interfaces/media-file-effects.persistence';

export interface MediaFileEffectsRecordReadyInput {
  readonly generationId: string;
  readonly finalizeReceiptId: string;
}

export interface MediaFileEffectsReadyRecorder {
  recordReady(input: MediaFileEffectsRecordReadyInput): Promise<MediaRecordFileReadyResult>;
}

/** Private coordinator: PostgreSQL commits FINALIZE before it calls the published recorder. */
export class MediaFileEffectsService {
  public constructor(
    private readonly effects: MediaFileEffectsRuntimePort,
    private readonly recorder: MediaFileEffectsReadyRecorder,
  ) {}

  public enqueueReservedFile(
    input: MediaFileEffectsEnqueueRequest,
  ): Promise<MediaFileEffectsEnqueueResult> {
    return this.effects.enqueueReservedFile(input);
  }

  public async consume(
    input: MediaFileEffectsDispatchReceipt,
  ): Promise<MediaFileEffectsConsumeResult> {
    const result = await this.effects.consumeWithoutReady(input);
    if (result.kind !== 'FINALIZE_COMMITTED') return result;
    const ready = await this.recorder.recordReady({
      generationId: input.generationId,
      finalizeReceiptId: result.finalizeReceiptId,
    });
    if (ready.kind !== 'RECORDED' && ready.kind !== 'REPLAY') {
      return { kind: 'PROOF_PENDING', receipt: input, ready };
    }
    const acknowledged = await this.effects.acknowledgeReady(input);
    return acknowledged
      ? { kind: 'COMPLETED', receipt: input, ready }
      : { kind: 'PROOF_PENDING', receipt: input, ready };
  }

  public recover(input: MediaFileEffectRecoveryRequest): Promise<MediaFileEffectRecoveryResult> {
    return this.effects.recover(input);
  }
}
