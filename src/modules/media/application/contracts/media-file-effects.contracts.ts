import type { Readable } from 'node:stream';

import type { MediaFileKind } from './media-source.contracts';
import type { MediaRecordFileReadyResult } from './media-immutable-content.contracts';

export type MediaFileEffectStage = 'ALLOCATE' | 'WRITE' | 'FINALIZE';

/** A durable worker receipt; fence and attempt are deliberately not part of its operation key. */
export interface MediaFileEffectsDispatchReceipt {
  readonly outboxId: string;
  readonly receiptId: string;
  readonly generationId: string;
  readonly sessionId: string;
  readonly stage: MediaFileEffectStage;
  readonly operationKey: string;
  readonly fenceToken: number;
  readonly attempt: number;
}

/** Raw ingress is accepted only after MDI-001 has committed the reservation and ALLOCATE intent. */
export interface MediaFileEffectsEnqueueRequest {
  readonly generationId: string;
  readonly sessionId: string;
  readonly initialIntentId: string;
  readonly kind: MediaFileKind;
  readonly body: Readable;
}

export type MediaFileEffectsEnqueueResult =
  | { readonly kind: 'ENQUEUED' | 'REPLAY'; readonly receipt: MediaFileEffectsDispatchReceipt }
  | { readonly kind: 'INVALID' | 'STALE_OR_CONFLICT' | 'UNAVAILABLE' };

export type MediaFileEffectsConsumeResult =
  | {
      readonly kind: 'COMPLETED';
      readonly receipt: MediaFileEffectsDispatchReceipt;
      readonly ready?: MediaRecordFileReadyResult;
    }
  | {
      /** FINALIZE evidence committed, but recordReady has not yet accepted the same durable receipt. */
      readonly kind: 'PROOF_PENDING';
      readonly receipt: MediaFileEffectsDispatchReceipt;
      readonly ready: MediaRecordFileReadyResult;
    }
  | {
      readonly kind: 'RETRY_SCHEDULED';
      readonly receipt: MediaFileEffectsDispatchReceipt;
      readonly retryAt: Date;
    }
  | { readonly kind: 'TERMINAL'; readonly receipt: MediaFileEffectsDispatchReceipt }
  | { readonly kind: 'STALE_OR_CONFLICT' | 'UNAVAILABLE' };

export interface MediaFileEffectRecoveryRequest {
  readonly generationId: string;
  readonly stage?: MediaFileEffectStage;
}

export type MediaFileEffectRecoveryResult =
  | {
      readonly kind: 'REPLAY' | 'RECOVERED' | 'TERMINAL';
      readonly receipt: MediaFileEffectsDispatchReceipt;
    }
  | { readonly kind: 'STALE_OR_CONFLICT' | 'UNAVAILABLE' };
