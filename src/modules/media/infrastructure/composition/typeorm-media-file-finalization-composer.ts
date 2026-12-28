import type { Readable } from 'node:stream';

import type { DataSource, EntityManager } from 'typeorm';

import type {
  MediaAdmittedLesson,
  MediaReserveFile,
  MediaReserveFileResult,
} from '../../application/contracts/media-immutable-content.contracts';
import type {
  MediaFileEffectRecoveryRequest,
  MediaFileEffectRecoveryResult,
  MediaFileEffectsConsumeResult,
  MediaFileEffectsDispatchReceipt,
  MediaFileEffectsEnqueueResult,
} from '../../application/contracts/media-file-effects.contracts';
import type { MediaSourceIngressPort } from '../../application/interfaces/media-source-ingress.port';
import { TypeOrmMediaFileEffectsFactory } from '../persistence/typeorm-media-file-effects.factory';
import { TypeOrmMediaImmutableContentFactory } from '../persistence/typeorm-media-immutable-content.factory';

/** A caller has committed the MDI-001 reservation before private ingress may begin. */
export type MediaFileFinalizationEnqueueResult =
  | MediaFileEffectsEnqueueResult
  | { readonly kind: 'RESERVATION_REJECTED'; readonly reservation: MediaReserveFileResult };

/**
 * Private application composition for admitted Media files.
 *
 * It does not create an admission, controller, public route, or Catalog transition. Its caller
 * owns the trusted MDI-001 admission transaction and invokes enqueue only after that transaction
 * has committed. Every byte effect and READY transition remains owned by the existing factory.
 */
export class TypeOrmMediaFileFinalizationComposer {
  private readonly effects: TypeOrmMediaFileEffectsFactory;

  public constructor(dataSource: DataSource, ingress: MediaSourceIngressPort) {
    this.effects = new TypeOrmMediaFileEffectsFactory(dataSource, ingress);
  }

  /** Reserves MDI-001 immutable content inside the caller's active, trusted admission transaction. */
  public reserveInAdmission(
    manager: EntityManager,
    scope: MediaAdmittedLesson,
    reservation: MediaReserveFile,
  ): Promise<MediaReserveFileResult> {
    return TypeOrmMediaImmutableContentFactory.withAdmittedTransaction(manager, scope).reserveFile(
      reservation,
    );
  }

  /** Starts ingress only from a committed MDI-001 reservation and its immutable identifiers. */
  public enqueueCommittedReservation(
    reservation: MediaReserveFileResult,
    body: Readable,
  ): Promise<MediaFileFinalizationEnqueueResult> {
    if (reservation.kind !== 'CREATED' && reservation.kind !== 'REPLAY') {
      return Promise.resolve({ kind: 'RESERVATION_REJECTED', reservation });
    }
    return this.effects.enqueueReservedFile({
      generationId: reservation.reference.generationId,
      sessionId: reservation.sessionId,
      initialIntentId: reservation.initialIntentId,
      kind: reservation.reference.kind,
      body,
    });
  }

  /** Advances one exact durable work receipt through the existing private finalizer and recorder. */
  public advance(receipt: MediaFileEffectsDispatchReceipt): Promise<MediaFileEffectsConsumeResult> {
    return this.effects.consume(receipt);
  }

  /** Reconciles an owned durable receipt using the existing nonrecursive recovery graph. */
  public recover(request: MediaFileEffectRecoveryRequest): Promise<MediaFileEffectRecoveryResult> {
    return this.effects.recover(request);
  }
}
