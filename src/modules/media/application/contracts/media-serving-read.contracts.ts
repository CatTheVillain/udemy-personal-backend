import type { SanitizedMarkdown } from '../../domain/media-markdown';
import type { MediaContentKind } from './media-source.contracts';

/** A Catalog-attested immutable identity. Callers must not derive any field from request input. */
export interface MediaServingTrustedTuple {
  readonly courseId: string;
  readonly authorizedContentRevisionId: string;
  readonly stableLessonId: string;
  readonly contentProvenanceId: string;
  readonly contentRef: string;
  readonly contentKind: MediaContentKind;
  readonly lessonContentVersion: number;
}

/** The durable, post-finalization file identity which a reader may use after the admission commit. */
export interface MediaServingFileDescriptor {
  readonly generationId: string;
  readonly receiptId: string;
  readonly objectIdentity: string;
  readonly sha256: string;
  readonly byteLength: number;
}

export type MediaServingExactReadResult =
  | { readonly kind: 'READY_TEXT'; readonly document: SanitizedMarkdown }
  | { readonly kind: 'READY_FILE'; readonly file: MediaServingFileDescriptor }
  | { readonly kind: 'ABSENT' | 'NOT_READY' | 'UNAVAILABLE' };

export interface MediaServingReadPort {
  readExactForServing(input: MediaServingTrustedTuple): Promise<MediaServingExactReadResult>;
}
