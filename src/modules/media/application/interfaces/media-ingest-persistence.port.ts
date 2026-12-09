import type {
  MediaAdmitFileCommand,
  MediaAuthorScope,
  MediaAuthorSource,
  MediaIngestResult,
  MediaValidatedFile,
} from '../contracts/media-ingest.contracts';
import type { MediaStorageReceipt } from './media-storage.port';

export const MEDIA_INGEST_PERSISTENCE_PORT = Symbol('MediaIngestPersistencePort');

export type MediaAdmittedState = 'PENDING' | 'READY';

export interface MediaFileAdmission {
  readonly command: MediaAdmitFileCommand;
  readonly admissionToken: string;
  readonly expectedSha256: string;
  readonly state: MediaAdmittedState;
  /** Remaining operation and owner-lane validity measured by PostgreSQL before commit. */
  readonly validForMs: number;
}

export interface MediaAuthorizedEffect {
  readonly admission: MediaFileAdmission;
  readonly fence: string;
  readonly authorizationToken: string;
  readonly action: 'PUT' | 'HEAD';
  readonly receipt: MediaStorageReceipt;
}

export type MediaPreparedUpload =
  | { readonly kind: 'already_ready' }
  | { readonly kind: 'effect'; readonly effect: MediaAuthorizedEffect };

export type MediaCompletionProof = 'VERIFIED' | 'MISMATCH';

export interface MediaIngestDeadline {
  readonly signal: AbortSignal;
  remainingMs(): number;
}

/** Each method runs its own short transaction; provider work starts after authorization commits. */
export interface MediaIngestPersistencePort {
  list(scope: MediaAuthorScope): Promise<MediaIngestResult<readonly MediaAuthorSource[]>>;
  admit(
    command: MediaAdmitFileCommand,
    deadline: MediaIngestDeadline,
  ): Promise<MediaIngestResult<MediaFileAdmission>>;
  prepare(
    admission: MediaFileAdmission,
    file: MediaValidatedFile,
    deadline: MediaIngestDeadline,
  ): Promise<MediaIngestResult<MediaPreparedUpload>>;
  authorizeHead(
    afterPut: MediaAuthorizedEffect,
    deadline: MediaIngestDeadline,
  ): Promise<MediaIngestResult<MediaAuthorizedEffect>>;
  authorizePut(
    afterAbsent: MediaAuthorizedEffect,
    deadline: MediaIngestDeadline,
  ): Promise<MediaIngestResult<MediaAuthorizedEffect>>;
  authorizeGet(
    afterMatchingHead: MediaAuthorizedEffect,
    deadline: MediaIngestDeadline,
  ): Promise<MediaIngestResult<void>>;
  complete(
    effect: MediaAuthorizedEffect,
    proof: MediaCompletionProof,
    deadline: MediaIngestDeadline,
  ): Promise<MediaIngestResult<void>>;
  /** Deletes the exact lease in a separately bounded transaction, including after cancellation. */
  release(admission: MediaFileAdmission): Promise<void>;
}
