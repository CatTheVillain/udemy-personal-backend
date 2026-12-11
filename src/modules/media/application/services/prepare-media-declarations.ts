import { parseMediaMarkdown } from '../../domain/media-markdown';
import { MAX_MEDIA_FILE_BYTES } from '../contracts/media-ingest.contracts';
import {
  MEDIA_DOCUMENT_BYTES,
  MediaAuthoredLesson,
  MediaPreparationResult,
  PreparedMediaSource,
} from '../contracts/media-source.contracts';

const MAX_NEW_FILES = 16;
const MAX_DECLARED_BYTES = 512 * 1024 * 1024;

/** Prepares authored content before the Catalog write transaction takes locks. */
export function prepareMediaDeclarations(
  lessons: readonly MediaAuthoredLesson[],
): MediaPreparationResult {
  const sources = new Map<number, PreparedMediaSource>();
  let fileCount = 0;
  let declaredBytes = 0;
  for (const lesson of lessons) {
    const declaration = lesson.mediaSource;
    if (declaration === undefined) continue;

    if (declaration.kind === 'NEW_FILE') {
      fileCount += 1;
      declaredBytes += declaration.expectedByteLength;
      const fileLimit = MAX_MEDIA_FILE_BYTES[declaration.contentKind];
      if (
        fileCount > MAX_NEW_FILES ||
        declaredBytes > MAX_DECLARED_BYTES ||
        declaration.expectedByteLength > fileLimit
      )
        return { kind: 'invalid' };
      sources.set(lesson.order, declaration);
      continue;
    }

    if (Buffer.byteLength(declaration.markdown) > MEDIA_DOCUMENT_BYTES) return { kind: 'invalid' };
    const document = parseMediaMarkdown(declaration.markdown);
    if (document === null) return { kind: 'invalid' };
    sources.set(lesson.order, { kind: 'NEW_TEXT', document });
  }
  return { kind: 'valid', sources };
}
