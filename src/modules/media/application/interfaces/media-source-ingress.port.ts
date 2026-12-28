import type { Readable } from 'node:stream';

import type {
  MediaFileKind,
  MediaIngestResult,
  MediaValidatedFile,
} from '../contracts/media-ingest.contracts';
import type { Nullable } from '#shared/types/absence.types';

export const MEDIA_SOURCE_INGRESS_PORT = Symbol('MediaSourceIngressPort');
export const MEDIA_PDF_STRUCTURE_VALIDATOR = Symbol('MediaPdfStructureValidator');

export interface MediaSpoolReservation {
  validate(
    body: Readable,
    expected: MediaValidatedFile,
    deadline: AbortSignal,
  ): Promise<MediaIngestResult<MediaValidatedFile>>;
  openReadStream(): Readable;
  release(): Promise<void>;
}

/**
 * Private finalization distinguishes temporary local spool saturation from a capability that is
 * unavailable. The legacy authoring path deliberately retains its nullable reservation contract.
 */
export type MediaFinalizationReservationResult =
  | { readonly kind: 'RESERVED'; readonly reservation: MediaSpoolReservation }
  | { readonly kind: 'BUSY' }
  | { readonly kind: 'UNAVAILABLE' };

export interface MediaSourceIngressPort {
  reserve(kind: MediaFileKind, byteLength: number): Promise<Nullable<MediaSpoolReservation>>;
  /** Optional private capability; callers of the legacy ingress contract must not depend on it. */
  reserveForFinalization?(
    kind: MediaFileKind,
    byteLength: number,
  ): Promise<MediaFinalizationReservationResult>;
}

export interface MediaRandomAccessFile {
  readonly byteLength: number;
  read(position: number, length: number): Promise<Buffer>;
}

export interface MediaFileStructureValidator {
  accepts(file: MediaRandomAccessFile, signal: AbortSignal): Promise<boolean>;
}
