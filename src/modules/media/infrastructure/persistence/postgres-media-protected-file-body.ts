import { Readable } from 'node:stream';

import type { Nullable, Optional } from '#shared/types/absence.types';
import type { MediaProtectedFileByteInterval } from '../../application/interfaces/media-protected-file-reader.port';
import type { PostgresMediaProtectedFileReadView } from './postgres-media-protected-file-read-view';

const CHUNK_BYTES = 64 * 1024;

/** Pulls one bounded BYTEA slice at a time and owns the view until stream teardown. */
export class PostgresMediaProtectedFileBody extends Readable {
  private readonly expiry: NodeJS.Timeout;
  private next: number;
  private pending: Optional<Promise<Buffer>>;

  public constructor(
    private readonly view: PostgresMediaProtectedFileReadView,
    private readonly interval: MediaProtectedFileByteInterval,
  ) {
    super({ highWaterMark: CHUNK_BYTES });
    this.next = interval.start;
    // The deadline also applies to a body handed back but never consumed.
    this.on('error', () => undefined);
    this.expiry = setTimeout(
      () => this.destroy(new Error('Media read expired.')),
      view.remainingMs,
    );
    this.expiry.unref();
  }

  public override _read(): void {
    if (this.pending !== undefined || this.destroyed) return;
    if (this.next > this.interval.end) {
      this.push(null);
      return;
    }

    const length = Math.min(CHUNK_BYTES, this.interval.end - this.next + 1);
    this.pending = this.view.read(this.next, length);
    void this.pending.then(
      (chunk) => {
        this.pending = undefined;
        if (this.destroyed) return;
        this.next += chunk.length;
        this.push(chunk);
      },
      () => {
        this.pending = undefined;
        this.destroy(new Error('Media byte slice unavailable.'));
      },
    );
  }

  public override _destroy(
    error: Nullable<Error>,
    callback: (error: Nullable<Error>) => void,
  ): void {
    clearTimeout(this.expiry);
    void this.closeView().then(
      () => callback(error),
      () => callback(error ?? new Error('Media read cleanup failed.')),
    );
  }

  private async closeView(): Promise<void> {
    // A query already sent to PostgreSQL is bounded by statement_timeout. Wait
    // for it before returning the connection, even if the consumer disconnects.
    await this.pending?.catch(() => undefined);
    await this.view.close();
  }
}
