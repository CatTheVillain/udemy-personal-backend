import type { CatalogMediaStartSelector } from '../../../catalog/application/contracts/catalog-media-start-context.contracts';
import type {
  MediaReservationFailureKind,
  MediaReservationSuccessKind,
  MediaReserveFile,
  MediaReserveFileResult,
  MediaReserveText,
  MediaReserveTextResult,
} from './media-immutable-content.contracts';

export type MediaStartSelector = CatalogMediaStartSelector;

/** The server supplies the authenticated actor from its trusted context. */
export interface MediaStartActor {
  readonly actorId: string;
}

export interface MediaStartFileCandidate {
  readonly kind: 'FILE';
  readonly reservation: MediaReserveFile;
}

export interface MediaStartTextCandidate {
  readonly kind: 'TEXT';
  readonly reservation: MediaReserveText;
}

export type MediaStartCandidate = MediaStartFileCandidate | MediaStartTextCandidate;

/** Private START input carries selectors and reservation data only. */
export interface StartInstructorLessonContentCommand {
  readonly actor: MediaStartActor;
  readonly selector: MediaStartSelector;
  readonly candidate: MediaStartCandidate;
}

interface SuccessfulReservation {
  readonly kind: MediaReservationSuccessKind;
}

export type MediaCommittedFileReservation = Extract<MediaReserveFileResult, SuccessfulReservation>;
export type MediaCommittedTextReservation = Extract<MediaReserveTextResult, SuccessfulReservation>;

/** Successful results carry the exact private MDI-001 reservation after commit. */
export type StartInstructorLessonContentResult =
  | { readonly kind: 'FILE'; readonly reservation: MediaCommittedFileReservation }
  | { readonly kind: 'TEXT'; readonly reservation: MediaCommittedTextReservation }
  | { readonly kind: MediaReservationFailureKind };
