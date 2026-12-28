import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  open,
  readFile,
  readdir,
  realpath,
  statfs,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';
import type { Readable } from 'node:stream';

import type {
  MediaFileKind,
  MediaIngestResult,
  MediaValidatedFile,
} from '../../application/contracts/media-ingest.contracts';
import type {
  MediaFileStructureValidator,
  MediaFinalizationReservationResult,
  MediaRandomAccessFile,
  MediaSourceIngressPort,
  MediaSpoolReservation,
} from '../../application/interfaces/media-source-ingress.port';
import { Mp4StructureValidator } from './mp4-structure-validator';
import { hasPdfEnvelope, type PdfFileStructureValidator } from './qpdf-structure-validator';
import type { Nullable, Optional } from '#shared/types/absence.types';

const SPOOL_BYTES = 512 * 1024 * 1024;
const SPOOL_SLOTS = 2;
const CHUNK_BYTES = 64 * 1024;
const BODY_IDLE_MS = 15_000;
const VALIDATOR_TIMEOUT_MS = 15_000;
const TMPFS_MAGIC = 0x01021994;
const PRIVATE_FILE_MODE = 0o600;
const SPOOL_FILE = /^mdi5-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.part$/u;
const INVALID_BODY = { kind: 'refused', reason: 'INVALID_INPUT' } as const;

type VerifyStagedFile = (
  file: FileHandle,
  byteLength: number,
  signal: AbortSignal,
) => Promise<boolean>;

export class PrivateMediaSpool implements MediaSourceIngressPort {
  private readonly mp4 = new Mp4StructureValidator();
  private opening?: Promise<Nullable<PrivateSpoolRoot>>;

  public constructor(
    private readonly directory: Optional<string>,
    private readonly pdf?: PdfFileStructureValidator,
  ) {}

  public async reserve(
    kind: MediaFileKind,
    byteLength: number,
  ): Promise<Nullable<MediaSpoolReservation>> {
    const reserved = await this.reserveForFinalization(kind, byteLength);
    return reserved.kind === 'RESERVED' ? reserved.reservation : null;
  }

  public async reserveForFinalization(
    kind: MediaFileKind,
    byteLength: number,
  ): Promise<MediaFinalizationReservationResult> {
    const validator = kind === 'VIDEO' ? mp4Verification(this.mp4) : pdfVerification(this.pdf);
    if (validator === undefined || !Number.isSafeInteger(byteLength) || byteLength <= 0)
      return { kind: 'UNAVAILABLE' };
    this.opening ??= qualifySpoolRoot(this.directory).catch(() => null);
    const root = await this.opening;
    return root?.reserve(byteLength, validator) ?? { kind: 'UNAVAILABLE' };
  }
}

class PrivateSpoolRoot {
  private active = 0;

  public constructor(
    private readonly directory: string,
    private readonly quota: number,
    private chargedBytes: number,
  ) {}

  public reserve(
    byteLength: number,
    validator: VerifyStagedFile,
  ): MediaFinalizationReservationResult {
    if (this.active >= SPOOL_SLOTS) return { kind: 'BUSY' };
    // A requested source larger than the entire qualified local spool cannot become available by
    // waiting for another holder, so it remains a terminal capability refusal.
    if (byteLength > this.quota) return { kind: 'UNAVAILABLE' };
    if (this.chargedBytes + byteLength > this.quota) return { kind: 'BUSY' };
    this.active += 1;
    this.chargedBytes += byteLength;
    return {
      kind: 'RESERVED',
      reservation: new PrivateSpoolReservation(
        join(this.directory, `mdi5-${randomUUID()}.part`),
        byteLength,
        validator,
        (removed) => {
          this.active -= 1;
          if (removed) this.chargedBytes -= byteLength;
        },
      ),
    };
  }
}

class PrivateSpoolReservation implements MediaSpoolReservation {
  private file?: FileHandle;
  private verified = false;
  private released = false;

  public constructor(
    private readonly path: string,
    private readonly reservedBytes: number,
    private readonly validator: VerifyStagedFile,
    private readonly releaseSlot: (removed: boolean) => void,
  ) {}

  public async validate(
    body: Readable,
    expected: MediaValidatedFile,
    ingress: AbortSignal,
  ): Promise<MediaIngestResult<MediaValidatedFile>> {
    ingress.throwIfAborted();
    if (this.released || this.file !== undefined || expected.byteLength !== this.reservedBytes) {
      return { kind: 'refused', reason: 'UNAVAILABLE' };
    }
    const file = await open(
      this.path,
      constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      PRIVATE_FILE_MODE,
    );
    this.file = file;
    const sha256 = createHash('sha256');
    let length = 0;
    while (true) {
      const bytes = await nextBodyChunk(body, ingress);
      if (bytes === null) break;
      if (length + bytes.length > expected.byteLength) return INVALID_BODY;
      sha256.update(bytes);
      for (let offset = 0; offset < bytes.length;) {
        ingress.throwIfAborted();
        const { bytesWritten } = await file.write(
          bytes,
          offset,
          bytes.length - offset,
          length + offset,
        );
        if (bytesWritten <= 0) return { kind: 'refused', reason: 'UNAVAILABLE' };
        offset += bytesWritten;
      }
      length += bytes.length;
    }
    const digest = sha256.digest('hex');
    if (length !== expected.byteLength || digest !== expected.sha256) return INVALID_BODY;

    const validatorDeadline = AbortSignal.any([ingress, AbortSignal.timeout(VALIDATOR_TIMEOUT_MS)]);
    if (!(await this.validator(file, length, validatorDeadline))) return INVALID_BODY;
    validatorDeadline.throwIfAborted();
    this.verified = true;
    return { kind: 'ok', value: { kind: expected.kind, byteLength: length, sha256: digest } };
  }

  public openReadStream(): Readable {
    if (!this.verified || this.file === undefined || this.released)
      throw new Error('Missing verified spool');
    return this.file.createReadStream({ start: 0, highWaterMark: CHUNK_BYTES, autoClose: false });
  }

  public async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    let removed = this.file === undefined;
    try {
      if (this.file !== undefined) {
        await this.file.close();
        await unlink(this.path);
        removed = true;
      }
    } finally {
      // Charge failed cleanup against quota until the root is safely reconciled.
      this.releaseSlot(removed);
    }
  }
}

function mp4Verification(validator: MediaFileStructureValidator): VerifyStagedFile {
  return (file, length, signal) => validator.accepts(randomAccess(file, length, signal), signal);
}

function pdfVerification(
  validator: Optional<PdfFileStructureValidator>,
): Optional<VerifyStagedFile> {
  if (validator === undefined) return undefined;
  return async (file, length, signal) => {
    signal.throwIfAborted();
    // Reopen the live inode with read-only access without handing the child a spool pathname.
    const readOnly = await open(`/proc/self/fd/${file.fd}`, constants.O_RDONLY);
    try {
      const original = await file.stat({ bigint: true });
      const checked = await readOnly.stat({ bigint: true });
      if (
        !checked.isFile() ||
        checked.ino !== original.ino ||
        checked.dev !== original.dev ||
        checked.size !== BigInt(length)
      ) {
        throw new Error('PDF scratch identity unavailable');
      }
      if (!(await hasPdfEnvelope(randomAccess(readOnly, length, signal)))) return false;
      return await validator.accepts(readOnly.fd, signal);
    } finally {
      await readOnly.close();
    }
  };
}

function randomAccess(
  file: FileHandle,
  length: number,
  signal: AbortSignal,
): MediaRandomAccessFile {
  return {
    byteLength: length,
    read: async (position, count) => {
      signal.throwIfAborted();
      if (
        !Number.isSafeInteger(position) ||
        position < 0 ||
        position > length ||
        !Number.isSafeInteger(count) ||
        count < 0 ||
        count > CHUNK_BYTES
      ) {
        throw new RangeError('Invalid bounded media read');
      }
      const output = Buffer.alloc(Math.min(count, length - position));
      let used = 0;
      while (used < output.length) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(output, used, output.length - used, position + used);
        if (bytesRead <= 0) break;
        used += bytesRead;
      }
      signal.throwIfAborted();
      return output.subarray(0, used);
    },
  };
}

async function qualifySpoolRoot(path: Optional<string>): Promise<Nullable<PrivateSpoolRoot>> {
  if (process.platform !== 'linux' || path === undefined || !isAbsolute(path)) return null;
  const directory = normalize(path).replace(/\/$/u, '');
  if (directory === '' || (await realpath(directory)) !== directory) return null;
  const owner = process.getuid?.();
  const root = await lstat(directory);
  if (!root.isDirectory() || root.uid !== owner || (root.mode & 0o077) !== 0) return null;
  const mounts = await readFile('/proc/self/mountinfo', 'utf8');
  const matchingMounts = mounts.split('\n').filter((entry) => {
    const mountPath = entry.split(' ')[4];
    return (
      mountPath?.replace(/\\([0-7]{3})/gu, (_escape: string, octal: string) =>
        String.fromCharCode(Number.parseInt(octal, 8)),
      ) === directory
    );
  });
  const mount = matchingMounts[0];
  if (matchingMounts.length !== 1 || mount === undefined) return null;
  const options = mount.split(' ')[5]?.split(',');
  if (
    !options?.includes('rw') ||
    !options.includes('noexec') ||
    !options.includes('nosuid') ||
    !options.includes('nodev')
  )
    return null;
  const filesystem = await statfs(directory);
  const quota = filesystem.bsize * filesystem.blocks;
  if (filesystem.type !== TMPFS_MAGIC || quota <= 0 || quota > SPOOL_BYTES) return null;

  let staleBytes = 0;
  for (const fileName of await readdir(directory)) {
    if (!SPOOL_FILE.test(fileName)) return null;
    const file = await lstat(join(directory, fileName));
    if (!file.isFile() || file.uid !== owner || file.nlink !== 1 || (file.mode & 0o177) !== 0)
      return null;
    staleBytes += file.size;
    if (staleBytes > quota) return null;
  }
  return new PrivateSpoolRoot(directory, quota, staleBytes);
}

/** Bounded paused-mode reads preserve the socket for a problem response on rejected bodies. */
function nextBodyChunk(body: Readable, deadline: AbortSignal): Promise<Nullable<Buffer>> {
  return new Promise((resolve, reject) => {
    const idle = setTimeout(() => fail(new Error('Idle media body')), BODY_IDLE_MS);
    const close = (): void => fail(new Error('Premature media body close'));
    const abort = (): void => fail(new Error('Media ingress deadline elapsed'));
    const end = (): void => finish(null);
    const cleanup = (): void => {
      clearTimeout(idle);
      deadline.removeEventListener('abort', abort);
      body.off('readable', read);
      body.off('error', fail);
      body.off('end', end);
      body.off('close', close);
    };
    const fail = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const finish = (bytes: Nullable<Buffer>): void => {
      cleanup();
      resolve(bytes);
    };
    const read = (): void => {
      if (body.readableLength > 0) {
        const bytes: unknown = body.read(Math.min(CHUNK_BYTES, body.readableLength));
        if (Buffer.isBuffer(bytes)) finish(bytes);
        else if (bytes !== null) fail(new Error('Invalid raw media stream'));
      } else if (body.readableEnded) {
        finish(null);
      } else if (body.destroyed) {
        close();
      }
    };
    deadline.addEventListener('abort', abort, { once: true });
    body.once('error', fail);
    body.once('end', end);
    body.once('close', close);
    body.on('readable', read);
    if (deadline.aborted) abort();
    else read();
  });
}
