import type { Readable } from 'node:stream';

export const MEDIA_STORAGE_PORT = Symbol('MediaStoragePort');

export interface MediaStorageReceipt {
  readonly key: string;
  readonly marker: string;
  readonly byteLength: number;
  readonly sha256: string;
}

export type MediaStoragePutOutcome = 'REPORTED_SUCCESS' | 'CONDITIONAL_REFUSAL' | 'UNCERTAIN';

export type MediaStorageVerification = 'VERIFIED' | 'ABSENT' | 'MISMATCH' | 'UNAVAILABLE';

export interface MediaStoragePort {
  /** Issues one conditional PUT. Its outcome does not establish readiness. */
  putOnce(
    source: MediaStorageReceipt,
    body: Readable,
    signal: AbortSignal,
  ): Promise<MediaStoragePutOutcome>;

  /** Only a matching HEAD may ask to authorize one immediate complete GET under the live fence. */
  verify(
    source: MediaStorageReceipt,
    signal: AbortSignal,
    authorizeGet: () => Promise<boolean>,
  ): Promise<MediaStorageVerification>;
}
