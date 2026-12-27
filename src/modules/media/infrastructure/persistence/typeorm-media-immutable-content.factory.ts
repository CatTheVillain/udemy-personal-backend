import { isUuid } from '#shared/validation/uuid.validation';

import type { DataSource, EntityManager } from 'typeorm';

import type {
  MediaActivateContent,
  MediaActivateContentResult,
  MediaAdmittedContentReservation,
  MediaAdmittedLesson,
  MediaLessonKey,
  MediaReadExactContent,
  MediaReadExactContentResult,
  MediaReadPresentationResult,
  MediaRecordFileReady,
  MediaRecordFileReadyResult,
} from '../../application/contracts/media-immutable-content.contracts';
import {
  isMediaContentVersion,
  isMediaLessonAssociation,
} from '../../application/contracts/media-immutable-content.validation';
import type {
  MediaContentTransaction,
  MediaContentTransactionWork,
} from '../../application/interfaces/media-immutable-content.persistence';
import { FileReadyRecorder } from '../../application/services/file-ready-recorder';
import { MediaContentActivation } from '../../application/services/media-content-activation';
import { MediaContentReservation } from '../../application/services/media-content-reservation';
import { TypeOrmMediaContentReservationRepository } from './repositories/typeorm-media-content-reservation.repository';
import { TypeOrmMediaFinalizeRepository } from './repositories/typeorm-media-finalize.repository';
import { TypeOrmMediaImmutableContentRepository } from './repositories/typeorm-media-immutable-content.repository';
import { TypeOrmMediaPresentationRepository } from './repositories/typeorm-media-presentation.repository';

/** Private composition seam. No HTTP, public provider, or evidence issuer is registered. */
export class TypeOrmMediaImmutableContentFactory {
  private readonly recorder: FileReadyRecorder;
  private readonly activation: MediaContentActivation;

  public constructor(private readonly dataSource: DataSource) {
    const transaction = new TypeOrmMediaContentTransaction(dataSource);
    this.recorder = new FileReadyRecorder(transaction);
    this.activation = new MediaContentActivation(transaction);
  }

  /** The caller owns authorization and commits or rolls back this same admission manager. */
  public static withAdmittedTransaction(
    manager: EntityManager,
    scope: MediaAdmittedLesson,
  ): MediaAdmittedContentReservation {
    if (!manager.queryRunner?.isTransactionActive)
      throw new Error('Media admission requires an active transaction.');
    return new MediaContentReservation(
      { ...scope, association: { ...scope.association } },
      new TypeOrmMediaContentReservationRepository(manager),
    );
  }

  public recordReady(input: MediaRecordFileReady): Promise<MediaRecordFileReadyResult> {
    return this.recorder.recordReady(input);
  }

  public activate(input: MediaActivateContent): Promise<MediaActivateContentResult> {
    return this.activation.activate(input);
  }

  public async readExactContent(
    input: MediaReadExactContent,
  ): Promise<MediaReadExactContentResult> {
    if (
      !isMediaLessonAssociation(input.association) ||
      !isUuid(input.contentRef) ||
      !isMediaContentVersion(input.bindingVersion)
    )
      return { kind: 'ABSENT' };
    try {
      return await new TypeOrmMediaImmutableContentRepository(this.dataSource.manager).readExact(
        input,
      );
    } catch {
      return { kind: 'UNAVAILABLE' };
    }
  }

  /** Future presentation only. Acquired content always uses its exact immutable reference. */
  public async readPresentation(input: MediaLessonKey): Promise<MediaReadPresentationResult> {
    if (!isUuid(input.courseId) || !isUuid(input.stableLessonId)) return { kind: 'UNAVAILABLE' };
    try {
      const pointer = await new TypeOrmMediaPresentationRepository(this.dataSource.manager).read(
        input,
      );
      return { kind: 'FOUND', ...pointer };
    } catch {
      return { kind: 'UNAVAILABLE' };
    }
  }
}

class TypeOrmMediaContentTransaction implements MediaContentTransaction {
  public constructor(private readonly dataSource: DataSource) {}

  public run<T>(work: MediaContentTransactionWork<T>): Promise<T> {
    return this.dataSource.transaction((manager) =>
      work({
        generations: new TypeOrmMediaImmutableContentRepository(manager),
        finalization: new TypeOrmMediaFinalizeRepository(manager),
        presentation: new TypeOrmMediaPresentationRepository(manager),
      }),
    );
  }
}
