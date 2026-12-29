import type { Nullable } from '#shared/types/absence.types';
import type { SanitizedMarkdown } from '../../domain/media-markdown';
import type {
  MediaActivateContent,
  MediaAdmittedLesson,
  MediaImmutableContentRef,
  MediaLessonKey,
  MediaPresentationPointer,
  MediaRecordFileReady,
  MediaReserveFile,
  MediaReserveFileResult,
  MediaReserveTextResult,
} from '../contracts/media-immutable-content.contracts';

export interface MediaPreparedFileReservation {
  readonly scope: MediaAdmittedLesson;
  readonly input: MediaReserveFile;
  readonly requestDigest: string;
}
export interface MediaPreparedTextReservation {
  readonly scope: MediaAdmittedLesson;
  readonly idempotencyKey: string;
  readonly requestDigest: string;
  readonly document: SanitizedMarkdown;
  readonly checksum: string;
}
export interface MediaReservationPersistence {
  reserveFile(input: MediaPreparedFileReservation): Promise<MediaReserveFileResult>;
  reserveText(input: MediaPreparedTextReservation): Promise<MediaReserveTextResult>;
}
export interface MediaContentReadiness {
  readonly reference: MediaImmutableContentRef;
  readonly state: 'PENDING' | 'READY' | 'FAILED';
  readonly isReady: boolean;
}
export interface MediaReadinessGeneration extends MediaContentReadiness {
  readonly lesson: MediaLessonKey;
  readonly expectedContentVersion: Nullable<number>;
  readonly readyReceiptId: Nullable<string>;
}
export interface MediaFinalizeFacts {
  readonly sessionId: string;
  readonly intentId: string;
  readonly verified: boolean;
  readonly exact: boolean;
  readonly currentFence: boolean;
  readonly eligible: boolean;
}
export interface MediaPresentationRepository {
  lock(lesson: MediaLessonKey): Promise<MediaPresentationPointer>;
  compareAndSet(input: MediaActivateContent): Promise<Nullable<MediaPresentationPointer>>;
}
export interface MediaGenerationRepository {
  findReadiness(generationId: string): Promise<Nullable<MediaReadinessGeneration>>;
  lockReadiness(generationId: string): Promise<Nullable<MediaReadinessGeneration>>;
  markReady(input: MediaRecordFileReady): Promise<void>;
  lockActivation(input: MediaActivateContent): Promise<Nullable<MediaContentReadiness>>;
}
export interface MediaFinalizeRepository {
  /** Locks the generation's upload session, if present, before locking the generation row. */
  lockUploadSession(generationId: string): Promise<void>;
  /** Locks FINALIZE evidence after the upload session and generation lock steps. */
  lockEvidence(input: MediaRecordFileReady): Promise<Nullable<MediaFinalizeFacts>>;
  consumeCurrentEvidence(input: MediaRecordFileReady): Promise<boolean>;
  completeEffect(generationId: string, evidence: MediaFinalizeFacts): Promise<void>;
}
export interface MediaContentTransactionScope {
  readonly generations: MediaGenerationRepository;
  readonly presentation: MediaPresentationRepository;
  readonly finalization: MediaFinalizeRepository;
}
export type MediaContentTransactionWork<T> = (scope: MediaContentTransactionScope) => Promise<T>;
export interface MediaContentTransaction {
  run<T>(work: MediaContentTransactionWork<T>): Promise<T>;
}
