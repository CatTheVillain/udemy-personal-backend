import type { Readable } from 'node:stream';

import type { MediaFileKind } from '../contracts/media-ingest.contracts';

/**
 * Opens a file only from the immutable evidence that an already-committed
 * Learning admission returned. This port deliberately has no locator-only API.
 */
export const MEDIA_PROTECTED_FILE_READER_PORT = Symbol('MediaProtectedFileReaderPort');

export interface MediaProtectedFileDescriptor {
  readonly contentKind: MediaFileKind;
  readonly generationId: string;
  readonly receiptId: string;
  readonly objectIdentity: string;
  readonly sha256: string;
  readonly byteLength: number;
}

export interface MediaProtectedFileByteInterval {
  readonly start: number;
  readonly end: number;
}

export type MediaProtectedFileReadCapability =
  | { readonly kind: 'OBJECT_ABSENT' }
  | { readonly kind: 'UNAVAILABLE' }
  | {
      readonly kind: 'READY';
      readonly byteLength: number;
      readonly wholeSupported: boolean;
      readonly rangeSupported: boolean;
    };

export type MediaProtectedFileOpenResult =
  | { readonly kind: 'OBJECT_ABSENT' }
  | { readonly kind: 'UNAVAILABLE' }
  | { readonly kind: 'OPEN'; readonly body: Readable };

export interface MediaProtectedFileReaderPort {
  /**
   * Verifies that the exact immutable descriptor has a safe serving capability.
   * It must not leak a locator or open an external body.
   */
  inspect(descriptor: MediaProtectedFileDescriptor): Promise<MediaProtectedFileReadCapability>;

  /** Opens at most the previously selected, inclusive byte interval. */
  open(
    descriptor: MediaProtectedFileDescriptor,
    interval?: MediaProtectedFileByteInterval,
  ): Promise<MediaProtectedFileOpenResult>;
}
