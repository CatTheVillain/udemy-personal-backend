import type { DataSource } from 'typeorm';

import type { Optional } from '#shared/types/absence.types';
import { isUuid } from '#shared/validation/uuid.validation';
import type {
  MediaProtectedFileByteInterval,
  MediaProtectedFileDescriptor,
  MediaProtectedFileOpenResult,
  MediaProtectedFileReadCapability,
  MediaProtectedFileReaderPort,
} from '../../application/interfaces/media-protected-file-reader.port';
import { PostgresMediaProtectedFileBody } from './postgres-media-protected-file-body';
import {
  PostgresMediaProtectedFileReadView,
  type PostgresMediaProtectedFileReadViewResult,
} from './postgres-media-protected-file-read-view';

// Size limits for the isolated serving profile, independent of intake limits.
const MAX_READ_BYTES = { VIDEO: 100 * 1024 * 1024, PDF: 25 * 1024 * 1024 } as const;
const MAX_OPEN_VIEWS = 2;
const SETUP_TIMEOUT_MS = 8_000;
const SHA256 = /^[0-9a-f]{64}$/u;

/** Reads the protected PostgreSQL BYTEA lane after the caller's admission has committed. */
export class TypeOrmMediaProtectedFileReader implements MediaProtectedFileReaderPort {
  private openViews = 0;

  public constructor(private readonly dataSource: DataSource) {}

  /** Verifies capability without returning bytes or retaining the view. */
  public async inspect(
    descriptor: MediaProtectedFileDescriptor,
  ): Promise<MediaProtectedFileReadCapability> {
    const immutable = qualifiedDescriptor(descriptor);
    if (immutable === undefined) return { kind: 'UNAVAILABLE' };

    const verified = await this.acquire(immutable);
    if (verified.kind !== 'READY') return { kind: verified.kind };
    try {
      await verified.view.close();
      return {
        kind: 'READY',
        byteLength: immutable.byteLength,
        wholeSupported: true,
        rangeSupported: true,
      };
    } catch {
      return { kind: 'UNAVAILABLE' };
    }
  }

  /** Independently opens a verified immutable view over the selected inclusive interval. */
  public async open(
    descriptor: MediaProtectedFileDescriptor,
    interval?: MediaProtectedFileByteInterval,
  ): Promise<MediaProtectedFileOpenResult> {
    const immutable = qualifiedDescriptor(descriptor);
    if (immutable === undefined) return { kind: 'UNAVAILABLE' };
    const selected = selectedInterval(immutable.byteLength, interval);
    if (selected === undefined) return { kind: 'UNAVAILABLE' };

    const verified = await this.acquire(immutable);
    if (verified.kind !== 'READY') return { kind: verified.kind };
    return { kind: 'OPEN', body: new PostgresMediaProtectedFileBody(verified.view, selected) };
  }

  private async acquire(
    descriptor: MediaProtectedFileDescriptor,
  ): Promise<PostgresMediaProtectedFileReadViewResult> {
    if (
      this.openViews >= MAX_OPEN_VIEWS ||
      !PostgresMediaProtectedFileReadView.supports(this.dataSource)
    ) {
      return { kind: 'UNAVAILABLE' };
    }
    this.openViews++;

    const controller = new AbortController();
    let timer: Optional<NodeJS.Timeout>;
    const expired = new Promise<PostgresMediaProtectedFileReadViewResult>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve({ kind: 'UNAVAILABLE' });
      }, SETUP_TIMEOUT_MS);
    });
    try {
      // The checkout/setup deadline returns to the caller without reclaiming a
      // slot that a late query runner may still own. verify always cleans it up.
      return await Promise.race([
        expired,
        PostgresMediaProtectedFileReadView.verify(
          this.dataSource,
          descriptor,
          controller.signal,
          () => {
            this.openViews--;
          },
        ),
      ]);
    } catch {
      return { kind: 'UNAVAILABLE' };
    } finally {
      clearTimeout(timer);
    }
  }
}

function qualifiedDescriptor(
  descriptor: MediaProtectedFileDescriptor,
): Optional<MediaProtectedFileDescriptor> {
  const { contentKind, generationId, receiptId, objectIdentity, sha256, byteLength } = descriptor;
  if (
    (contentKind !== 'VIDEO' && contentKind !== 'PDF') ||
    !isUuid(generationId) ||
    !isUuid(receiptId) ||
    !isUuid(objectIdentity) ||
    !SHA256.test(sha256) ||
    !Number.isSafeInteger(byteLength) ||
    byteLength <= 0 ||
    byteLength > MAX_READ_BYTES[contentKind]
  ) {
    return undefined;
  }
  return { contentKind, generationId, receiptId, objectIdentity, sha256, byteLength };
}

function selectedInterval(
  byteLength: number,
  interval?: MediaProtectedFileByteInterval,
): Optional<MediaProtectedFileByteInterval> {
  if (interval === undefined) return { start: 0, end: byteLength - 1 };
  const { start, end } = interval;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    end >= byteLength
  ) {
    return undefined;
  }
  return { start, end };
}
