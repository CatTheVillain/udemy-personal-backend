export type MediaFileKind = 'VIDEO' | 'PDF';
export type MediaSourceKind = MediaFileKind | 'TEXT';
export type MediaSourceState = 'NOT_READY' | 'READY' | 'FAILED';

export interface MediaAuthorScope {
  readonly actorId: string;
  readonly courseId: string;
  readonly revisionId: string;
}

export interface MediaAdmitFileCommand extends MediaAuthorScope {
  readonly stableLessonId: string;
  readonly operationLocator: string;
  readonly contentKind: MediaFileKind;
  readonly byteLength: number;
}

export interface MediaReadyFile {
  readonly stableLessonId: string;
  readonly kind: MediaFileKind;
  readonly state: 'READY';
}

export type MediaAuthorSource =
  | {
      readonly stableLessonId: string;
      readonly kind: MediaFileKind;
      readonly state: MediaSourceState;
      readonly operationLocator: string;
    }
  | {
      readonly stableLessonId: string;
      readonly kind: 'TEXT';
      readonly state: 'READY';
    };

export type MediaIngestFailure =
  | 'INSTRUCTOR_REQUIRED'
  | 'NOT_FOUND'
  | 'DRAFT_CONFLICT'
  | 'BUSY'
  | 'INVALID_INPUT'
  | 'TOO_LARGE'
  | 'UNSUPPORTED_MEDIA'
  | 'UNAVAILABLE';

export type MediaIngestResult<Value> =
  | { readonly kind: 'ok'; readonly value: Value }
  | { readonly kind: 'refused'; readonly reason: MediaIngestFailure };

export interface MediaValidatedFile {
  readonly kind: MediaFileKind;
  readonly byteLength: number;
  readonly sha256: string;
}

export const MAX_MEDIA_FILE_BYTES: Readonly<Record<MediaFileKind, number>> = {
  VIDEO: 256 * 1024 * 1024,
  PDF: 25 * 1024 * 1024,
};
