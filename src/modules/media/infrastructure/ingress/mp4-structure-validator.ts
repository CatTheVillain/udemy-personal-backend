import type {
  MediaFileStructureValidator,
  MediaRandomAccessFile,
} from '../../application/interfaces/media-source-ingress.port';
import { InvalidMp4, Mp4SampleLayout, type Mp4Box, type Mp4Source } from './mp4-sample-layout';
import type { Optional } from '#shared/types/absence.types';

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
// Keep the original structural limit and bound the combined traversal to the sum of both caps.
const MAX_BOXES = 16_384;
const MAX_FRAGMENT_CHILD_BOXES = 65_536;
const MAX_BRAND_BYTES = 4096;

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

class Mp4Structure implements Mp4Source {
  private remainingBoxes = MAX_BOXES;
  private remainingFragmentChildBoxes = MAX_FRAGMENT_CHILD_BOXES;

  public constructor(
    private readonly file: MediaRandomAccessFile,
    private readonly signal: AbortSignal,
  ) {}

  public get byteLength(): number {
    return this.file.byteLength;
  }

  public async isVideo(): Promise<boolean> {
    let movie: Optional<Mp4Box>;
    let hasFileType = false;
    const fragments: Mp4Box[] = [];
    const media: Mp4Box[] = [];
    for await (const box of this.boxes(0, this.byteLength)) {
      if (!hasFileType) {
        if (box.type !== 'ftyp' || !(await this.hasMp4Brand(box))) return false;
        hasFileType = true;
      } else if (box.type === 'ftyp') {
        return false;
      } else if (box.type === 'moov') {
        if (movie !== undefined) return false;
        movie = box;
      } else if (box.type === 'moof') {
        fragments.push(box);
      } else if (box.type === 'mdat' && box.payload < box.end) {
        media.push(box);
      }
    }
    return (
      movie !== undefined &&
      media.length !== 0 &&
      new Mp4SampleLayout(this, media).hasVideoSamples(movie, fragments)
    );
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

  public async *boxes(start: number, end: number, scope?: 'fragment'): AsyncGenerator<Mp4Box> {
    let cursor = start;
    while (cursor < end) {
      const remaining =
        scope === 'fragment' ? this.remainingFragmentChildBoxes-- : this.remainingBoxes--;
      if (remaining <= 0 || end - cursor < 8) throw new InvalidMp4();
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
      yield { type, start: cursor, payload: cursor + headerLength, end: cursor + size };
      cursor += size;
    }
  }

  public async read(position: number, length: number): Promise<Buffer> {
    this.signal.throwIfAborted();
    const value = await this.file.read(position, length);
    this.signal.throwIfAborted();
    if (value.length !== length) throw new InvalidMp4();
    return value;
  }
}
