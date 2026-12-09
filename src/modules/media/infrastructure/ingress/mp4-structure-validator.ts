import type {
  MediaFileStructureValidator,
  MediaRandomAccessFile,
} from '../../application/interfaces/media-source-ingress.port';
import type { Optional } from '#shared/types/absence.types';

interface Mp4Box {
  readonly type: string;
  readonly payload: number;
  readonly end: number;
}

const MP4_BRANDS = new Set([
  'isom',
  'iso2',
  'iso3',
  'iso4',
  'iso5',
  'iso6',
  'iso7',
  'iso8',
  'iso9',
  'mp41',
  'mp42',
  'avc1',
  'M4V ',
  'dash',
  'cmfc',
  'cmfs',
]);
const MAX_BOXES = 16_384;
const MAX_BRAND_BYTES = 4096;

class InvalidMp4 extends Error {}

export class Mp4StructureValidator implements MediaFileStructureValidator {
  public async accepts(file: MediaRandomAccessFile, signal: AbortSignal): Promise<boolean> {
    try {
      return await new Mp4Structure(file, signal).isVideo();
    } catch (error: unknown) {
      if (error instanceof InvalidMp4) return false;
      throw error;
    }
  }
}

class Mp4Structure {
  private remainingBoxes = MAX_BOXES;

  public constructor(
    private readonly file: MediaRandomAccessFile,
    private readonly signal: AbortSignal,
  ) {}

  public async isVideo(): Promise<boolean> {
    const topLevel = this.boxes(0, this.file.byteLength);
    let hasMovie = false;
    let hasMedia = false;
    let hasFileType = false;
    for await (const box of topLevel) {
      if (!hasFileType) {
        if (box.type !== 'ftyp' || !(await this.hasMp4Brand(box))) return false;
        hasFileType = true;
      } else if (box.type === 'ftyp') {
        return false;
      } else if (box.type === 'moov') {
        if (hasMovie || !(await this.hasVideoMetadata(box))) return false;
        hasMovie = true;
      } else if (box.type === 'mdat') {
        hasMedia ||= box.end > box.payload;
      }
    }
    return hasFileType && hasMovie && hasMedia;
  }

  private async hasMp4Brand(box: Mp4Box): Promise<boolean> {
    const length = box.end - box.payload;
    if (length < 8 || length > MAX_BRAND_BYTES || length % 4 !== 0) return false;
    const bytes = await this.read(box.payload, length);
    if (MP4_BRANDS.has(bytes.toString('latin1', 0, 4))) return true;
    for (let offset = 8; offset < bytes.length; offset += 4) {
      if (MP4_BRANDS.has(bytes.toString('latin1', offset, offset + 4))) return true;
    }
    return false;
  }

  private async hasVideoMetadata(movie: Mp4Box): Promise<boolean> {
    let hasMovieHeader = false;
    let hasVideoTrack = false;
    for await (const box of this.boxes(movie.payload, movie.end)) {
      if (box.type === 'mvhd') {
        if (hasMovieHeader || box.payload === box.end) return false;
        const version = (await this.read(box.payload, 1))[0];
        const payloadLength = box.end - box.payload;
        if (!(
          (version === 0 && payloadLength === 100) ||
          (version === 1 && payloadLength === 112)
        )) {
          return false;
        }
        hasMovieHeader = true;
      } else if (box.type === 'trak') {
        hasVideoTrack = (await this.isVideoTrack(box)) || hasVideoTrack;
      }
    }
    return hasMovieHeader && hasVideoTrack;
  }

  private async isVideoTrack(track: Mp4Box): Promise<boolean> {
    let media: Optional<Mp4Box>;
    for await (const box of this.boxes(track.payload, track.end)) {
      if (box.type !== 'mdia') continue;
      if (media !== undefined) throw new InvalidMp4();
      media = box;
    }
    if (media === undefined) throw new InvalidMp4();
    let handler: Optional<string>;
    for await (const box of this.boxes(media.payload, media.end)) {
      if (box.type !== 'hdlr') continue;
      if (handler !== undefined || box.end - box.payload < 24) throw new InvalidMp4();
      const bytes = await this.read(box.payload, 12);
      if (bytes.readUInt32BE(0) !== 0) throw new InvalidMp4();
      handler = bytes.toString('latin1', 8, 12);
    }
    if (handler === undefined) throw new InvalidMp4();
    return handler === 'vide';
  }

  private async *boxes(start: number, end: number): AsyncGenerator<Mp4Box> {
    let cursor = start;
    while (cursor < end) {
      if (this.remainingBoxes-- === 0 || end - cursor < 8) throw new InvalidMp4();
      const header = await this.read(cursor, 8);
      const shortSize = header.readUInt32BE(0);
      const type = header.toString('latin1', 4, 8);
      const headerLength = (shortSize === 1 ? 16 : 8) + (type === 'uuid' ? 16 : 0);
      if (end - cursor < headerLength) throw new InvalidMp4();
      let size = shortSize;
      if (shortSize === 1) {
        const extended = (await this.read(cursor + 8, 8)).readBigUInt64BE();
        if (extended > BigInt(end - cursor)) throw new InvalidMp4();
        size = Number(extended);
      } else if (shortSize === 0) {
        // A size-to-EOF box must be final, and is only allowed at file level.
        if (start !== 0) throw new InvalidMp4();
        size = end - cursor;
      }
      if (size < headerLength || size > end - cursor) throw new InvalidMp4();
      yield { type, payload: cursor + headerLength, end: cursor + size };
      cursor += size;
    }
  }

  private async read(position: number, length: number): Promise<Buffer> {
    this.signal.throwIfAborted();
    const value = await this.file.read(position, length);
    this.signal.throwIfAborted();
    if (value.length !== length) throw new InvalidMp4();
    return value;
  }
}
