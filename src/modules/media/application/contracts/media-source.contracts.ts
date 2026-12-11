import type { SanitizedMarkdown } from '../../domain/media-markdown';

import type { MediaFileKind } from './media-ingest.contracts';

export type { MediaFileKind } from './media-ingest.contracts';
export type MediaContentKind = MediaFileKind | 'TEXT';

export interface MediaNewFile {
  readonly kind: 'NEW_FILE';
  readonly contentKind: MediaFileKind;
  readonly expectedSha256: string;
  readonly expectedByteLength: number;
}

export interface MediaNewText {
  readonly kind: 'NEW_TEXT';
  readonly markdown: string;
}

export type MediaSourceDeclaration = MediaNewFile | MediaNewText;
export type PreparedMediaSource = MediaNewFile | PreparedMediaText;

export interface PreparedMediaText {
  readonly kind: 'NEW_TEXT';
  readonly document: SanitizedMarkdown;
}

export interface MediaAuthoredLesson {
  readonly order: number;
  readonly mediaSource?: MediaSourceDeclaration;
}

export interface MediaAttachment {
  readonly courseId: string;
  readonly courseRevisionId: string;
  readonly stableLessonId: string;
  readonly contentProvenanceId: string;
  readonly contentKind: MediaContentKind;
  readonly source: PreparedMediaSource;
}

export type MediaPreparationResult =
  | { readonly kind: 'valid'; readonly sources: ReadonlyMap<number, PreparedMediaSource> }
  | { readonly kind: 'invalid' };

export const MEDIA_DOCUMENT_BYTES = 16_384;
