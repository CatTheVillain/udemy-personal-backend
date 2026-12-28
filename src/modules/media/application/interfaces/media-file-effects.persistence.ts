import type {
  MediaFileEffectRecoveryRequest,
  MediaFileEffectRecoveryResult,
  MediaFileEffectsConsumeResult,
  MediaFileEffectsDispatchReceipt,
  MediaFileEffectsEnqueueRequest,
  MediaFileEffectsEnqueueResult,
} from '../contracts/media-file-effects.contracts';

/** Internal boundary between the private coordinator and PostgreSQL effect owner. */
export interface MediaFileEffectsRuntimePort {
  enqueueReservedFile(
    input: MediaFileEffectsEnqueueRequest,
  ): Promise<MediaFileEffectsEnqueueResult>;
  consumeWithoutReady(
    input: MediaFileEffectsDispatchReceipt,
  ): Promise<MediaFileEffectsConsumeRawResult>;
  acknowledgeReady(input: MediaFileEffectsDispatchReceipt): Promise<boolean>;
  recover(input: MediaFileEffectRecoveryRequest): Promise<MediaFileEffectRecoveryResult>;
}

export type MediaFileEffectsConsumeRawResult =
  | MediaFileEffectsConsumeResult
  | { readonly kind: 'FINALIZE_COMMITTED'; readonly finalizeReceiptId: string };
