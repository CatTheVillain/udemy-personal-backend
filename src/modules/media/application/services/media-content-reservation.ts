import { createHash } from 'node:crypto';

import { parseMediaMarkdown } from '../../domain/media-markdown';
import type {
  MediaAdmittedContentReservation,
  MediaAdmittedLesson,
  MediaReserveFile,
  MediaReserveFileResult,
  MediaReserveText,
  MediaReserveTextResult,
} from '../contracts/media-immutable-content.contracts';
import {
  isMediaAdmittedLesson,
  isMediaContentVersion,
  isMediaReservationKey,
  isMediaSha256,
} from '../contracts/media-immutable-content.validation';
import { MAX_MEDIA_FILE_BYTES } from '../contracts/media-ingest.contracts';
import { MEDIA_DOCUMENT_BYTES } from '../contracts/media-source.contracts';
import type { MediaReservationPersistence } from '../interfaces/media-immutable-content.persistence';

export class MediaContentReservation implements MediaAdmittedContentReservation {
  public constructor(
    private readonly scope: MediaAdmittedLesson,
    private readonly persistence: MediaReservationPersistence,
  ) {}

  public async reserveFile(input: MediaReserveFile): Promise<MediaReserveFileResult> {
    if (
      !isMediaAdmittedLesson(this.scope) ||
      !isMediaReservationKey(input.idempotencyKey) ||
      (input.kind !== 'VIDEO' && input.kind !== 'PDF') ||
      !isMediaContentVersion(input.expectedPresentationVersion) ||
      !isMediaSha256(input.expectedSha256) ||
      !Number.isSafeInteger(input.expectedByteLength) ||
      input.expectedByteLength <= 0 ||
      input.expectedByteLength > MAX_MEDIA_FILE_BYTES[input.kind] ||
      !(input.expiresAt instanceof Date) ||
      !Number.isFinite(input.expiresAt.getTime())
    )
      return { kind: 'INVALID' };
    if (
      this.scope.actorId.toLowerCase() !== this.scope.ownerId.toLowerCase() ||
      this.scope.contentKind !== input.kind
    )
      return { kind: 'DENIED' };

    const reservation = { ...input, expiresAt: new Date(input.expiresAt.getTime()) };
    const requestDigest = sha256(
      JSON.stringify([
        input.kind,
        input.expectedPresentationVersion,
        input.expectedSha256,
        input.expectedByteLength,
        reservation.expiresAt.toISOString(),
      ]),
    );
    return this.persistence.reserveFile({ scope: this.scope, input: reservation, requestDigest });
  }

  public async reserveText(input: MediaReserveText): Promise<MediaReserveTextResult> {
    if (
      !isMediaAdmittedLesson(this.scope) ||
      !isMediaReservationKey(input.idempotencyKey) ||
      typeof input.markdown !== 'string' ||
      Buffer.byteLength(input.markdown) > MEDIA_DOCUMENT_BYTES
    )
      return { kind: 'INVALID' };
    if (
      this.scope.actorId.toLowerCase() !== this.scope.ownerId.toLowerCase() ||
      this.scope.contentKind !== 'TEXT'
    )
      return { kind: 'DENIED' };
    const document = parseMediaMarkdown(input.markdown);
    if (document === null) return { kind: 'INVALID' };
    // The replay identity includes original bytes even if different input parses to the same document.
    return this.persistence.reserveText({
      scope: this.scope,
      idempotencyKey: input.idempotencyKey,
      requestDigest: sha256(input.markdown),
      document,
      checksum: sha256(JSON.stringify(document)),
    });
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
