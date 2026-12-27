import type { Nullable } from '#shared/types/absence.types';

import type { SanitizedMarkdown } from '../../domain/media-markdown';
import type { MediaContentKind, MediaFileKind } from './media-source.contracts';

export interface MediaLessonKey {
  readonly courseId: string;
  readonly stableLessonId: string;
}

/** Exact opaque Catalog provenance presented only by the trusted owner composition. */
export interface MediaLessonAssociation extends MediaLessonKey {
  readonly courseRevisionId: string;
  readonly contentProvenanceId: string;
}

export interface MediaAdmittedLesson {
  readonly actorId: string;
  readonly ownerId: string;
  readonly association: MediaLessonAssociation;
  readonly contentKind: MediaContentKind;
}

export interface MediaReserveFile {
  readonly idempotencyKey: string;
  readonly kind: MediaFileKind;
  readonly expectedPresentationVersion: number;
  readonly expectedSha256: string;
  readonly expectedByteLength: number;
  readonly expiresAt: Date;
}

export interface MediaReserveText {
  readonly idempotencyKey: string;
  readonly markdown: string;
}

interface MediaReferenceIdentity {
  readonly contentRef: string;
  readonly bindingVersion: number;
}

export interface MediaFileGenerationRef extends MediaReferenceIdentity {
  readonly kind: MediaFileKind;
  readonly generationId: string;
}

export interface MediaTextRevisionRef extends MediaReferenceIdentity {
  readonly kind: 'TEXT';
  readonly textRevisionId: string;
}

export type MediaImmutableContentRef = MediaFileGenerationRef | MediaTextRevisionRef;
export type MediaReservationSuccessKind = 'CREATED' | 'REPLAY';
export type MediaReservationFailureKind = 'INVALID' | 'DENIED' | 'CONFLICT' | 'UNAVAILABLE';

interface MediaReservationFailure {
  readonly kind: MediaReservationFailureKind;
}

export type MediaReserveFileResult =
  | {
      readonly kind: MediaReservationSuccessKind;
      readonly reference: MediaFileGenerationRef;
      readonly sessionId: string;
      readonly initialIntentId: string;
    }
  | MediaReservationFailure;

export type MediaReserveTextResult =
  | { readonly kind: MediaReservationSuccessKind; readonly reference: MediaTextRevisionRef }
  | MediaReservationFailure;

/** A reservation joins the caller's existing admission transaction and never starts external work. */
export interface MediaAdmittedContentReservation {
  reserveFile(input: MediaReserveFile): Promise<MediaReserveFileResult>;
  reserveText(input: MediaReserveText): Promise<MediaReserveTextResult>;
}

export interface MediaRecordFileReady {
  readonly generationId: string;
  readonly finalizeReceiptId: string;
}

export type MediaRecordFileReadyFailureKind =
  'NOT_VERIFIED' | 'MISMATCH' | 'STALE_OR_CONFLICT' | 'UNAVAILABLE';

export type MediaRecordFileReadyResult =
  | { readonly kind: 'RECORDED' | 'REPLAY'; readonly reference: MediaFileGenerationRef }
  | { readonly kind: MediaRecordFileReadyFailureKind };

export interface MediaReadExactContent {
  readonly association: MediaLessonAssociation;
  readonly contentRef: string;
  readonly bindingVersion: number;
}

export type MediaReadExactContentResult =
  | { readonly kind: 'READY'; readonly reference: MediaFileGenerationRef }
  | {
      readonly kind: 'READY';
      readonly reference: MediaTextRevisionRef;
      readonly document: SanitizedMarkdown;
    }
  | { readonly kind: 'ABSENT' | 'NOT_READY' | 'UNAVAILABLE' };

export interface MediaPresentationPointer {
  readonly activeRef: Nullable<string>;
  readonly contentVersion: number;
}

export type MediaReadPresentationResult =
  ({ readonly kind: 'FOUND' } & MediaPresentationPointer) | { readonly kind: 'UNAVAILABLE' };

export interface MediaActivateContent {
  readonly association: MediaLessonAssociation;
  readonly contentKind: MediaContentKind;
  readonly contentRef: string;
  readonly expectedContentVersion: number;
}

export type MediaActivateContentResult =
  | { readonly kind: 'ACTIVATED'; readonly activeRef: string; readonly contentVersion: number }
  | { readonly kind: 'DENIED' | 'NOT_READY' | 'CONFLICT' | 'INVALID' | 'UNAVAILABLE' };
