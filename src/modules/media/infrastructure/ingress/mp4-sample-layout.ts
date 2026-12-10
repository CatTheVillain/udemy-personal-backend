import type { Optional } from '#shared/types/absence.types';

const VISUAL_SAMPLE_ENTRY_BYTES = 78;
const VISUAL_WIDTH_OFFSET = 24;
const VISUAL_HEIGHT_OFFSET = 26;
const VISUAL_FRAME_COUNT_OFFSET = 40;

export interface Mp4Box {
  readonly type: string;
  readonly start: number;
  readonly payload: number;
  readonly end: number;
}

export interface Mp4Source {
  readonly byteLength: number;
  boxes(start: number, end: number, scope?: 'fragment'): AsyncIterable<Mp4Box>;
  read(position: number, length: number): Promise<Buffer>;
}

interface Track {
  readonly id: number;
  readonly video: boolean;
  readonly information: Optional<Mp4Box>;
}

interface TrackTable {
  readonly boxes: Readonly<Record<string, Optional<Mp4Box>>>;
  readonly localDescriptions: ReadonlySet<number>;
}

interface SampleDefaults {
  readonly description: Optional<number>;
  readonly size: Optional<number>;
}

interface FragmentHeader extends SampleDefaults {
  readonly id: number;
  readonly base: Optional<number>;
  readonly baseIsMoof: boolean;
  readonly empty: boolean;
}

interface FragmentRun {
  readonly offset: Optional<number>;
  readonly sizes: SampleSizes;
}

interface FixedSampleSizes {
  readonly count: number;
  readonly size: Optional<number>;
}

interface TableSampleSizes {
  readonly count: number;
  readonly rows: Mp4Rows;
  readonly sizeBits: number;
  readonly sizeOffset: number;
}

type SampleSizes = FixedSampleSizes | TableSampleSizes;

interface ChunkRun {
  readonly firstChunk: number;
  readonly samplesPerChunk: number;
  readonly localDescription: boolean;
}

interface RowPage {
  readonly first: number;
  readonly end: number;
  readonly bytes: Buffer;
}

export class InvalidMp4 extends Error {}

export class Mp4SampleLayout {
  private readonly tracks = new Map<number, Track>();
  private readonly defaults = new Map<number, SampleDefaults>();
  private readonly tables = new Map<number, TrackTable>();

  public constructor(
    private readonly source: Mp4Source,
    private readonly media: readonly Mp4Box[],
  ) {}

  public async hasVideoSamples(movie: Mp4Box, fragments: readonly Mp4Box[]): Promise<boolean> {
    await this.readMovie(movie);
    let found = false;
    for (const track of this.tracks.values()) {
      if (track.video && (await this.hasRegularSamples(await this.trackTable(track)))) found = true;
    }
    for (const fragment of fragments) {
      if (await this.hasFragmentSamples(fragment)) found = true;
    }
    return found;
  }

  private async readMovie(movie: Mp4Box): Promise<void> {
    let header: Optional<Mp4Box>;
    let extendsBox: Optional<Mp4Box>;
    for await (const box of this.children(movie)) {
      if (box.type === 'mvhd') {
        if (header !== undefined) throw new InvalidMp4();
        header = box;
      } else if (box.type === 'trak') {
        const track = await this.readTrack(box);
        if (this.tracks.has(track.id)) throw new InvalidMp4();
        this.tracks.set(track.id, track);
      } else if (box.type === 'mvex') {
        if (extendsBox !== undefined) throw new InvalidMp4();
        extendsBox = box;
      }
    }
    if (header === undefined) throw new InvalidMp4();
    const version = (await this.prefix(header, 1)).readUInt8(0);
    if (!((version === 0 && length(header) === 100) || (version === 1 && length(header) === 112))) {
      throw new InvalidMp4();
    }
    if (extendsBox === undefined) return;
    for await (const box of this.children(extendsBox)) {
      if (box.type !== 'trex') continue;
      const bytes = await this.prefix(box, 24);
      const id = bytes.readUInt32BE(4);
      if (
        length(box) !== 24 ||
        bytes.readUInt32BE(0) !== 0 ||
        !this.tracks.has(id) ||
        this.defaults.has(id)
      ) {
        throw new InvalidMp4();
      }
      this.defaults.set(id, { description: bytes.readUInt32BE(8), size: bytes.readUInt32BE(16) });
    }
  }

  private async readTrack(track: Mp4Box): Promise<Track> {
    const { tkhd, mdia } = await this.select(track, ['tkhd', 'mdia']);
    if (tkhd === undefined || mdia === undefined) throw new InvalidMp4();
    const version = (await this.prefix(tkhd, 1)).readUInt8(0);
    if (version !== 0 && version !== 1) throw new InvalidMp4();
    const idOffset = version === 0 ? 12 : 20;
    const id = (await this.prefix(tkhd, idOffset + 4)).readUInt32BE(idOffset);
    const { hdlr, minf } = await this.select(mdia, ['hdlr', 'minf']);
    if (id === 0 || hdlr === undefined || length(hdlr) < 24) throw new InvalidMp4();
    const handler = await this.prefix(hdlr, 12);
    if (handler.readUInt32BE(0) !== 0) throw new InvalidMp4();
    return { id, video: handler.toString('latin1', 8, 12) === 'vide', information: minf };
  }

  private async trackTable(track: Track): Promise<TrackTable> {
    const cached = this.tables.get(track.id);
    if (cached !== undefined) return cached;
    const { stbl, dinf } = await this.select(track.information, ['stbl', 'dinf']);
    const boxes = await this.select(stbl, ['stsd', 'stsz', 'stz2', 'stco', 'co64', 'stsc', 'stts']);
    const { dref } = await this.select(dinf, ['dref']);
    const localReferences = new Set<number>();
    const localDescriptions = new Set<number>();
    for await (const [index, entry] of this.entries(dref)) {
      if (
        entry.type === 'url ' &&
        length(entry) === 4 &&
        (await this.prefix(entry, 4)).readUInt32BE(0) === 1
      ) {
        localReferences.add(index);
      }
    }
    for await (const [index, entry] of this.entries(boxes.stsd)) {
      const completeVisualEntry = track.video && length(entry) >= VISUAL_SAMPLE_ENTRY_BYTES;
      const bytes = await this.prefix(entry, completeVisualEntry ? VISUAL_SAMPLE_ENTRY_BYTES : 8);
      if (!localReferences.has(bytes.readUInt16BE(6))) continue;
      if (
        track.video &&
        (!completeVisualEntry ||
          bytes.readUInt16BE(VISUAL_WIDTH_OFFSET) === 0 ||
          bytes.readUInt16BE(VISUAL_HEIGHT_OFFSET) === 0 ||
          bytes.readUInt16BE(VISUAL_FRAME_COUNT_OFFSET) === 0)
      ) {
        continue;
      }
      localDescriptions.add(index);
    }
    const table = { boxes, localDescriptions };
    this.tables.set(track.id, table);
    return table;
  }

  private async *entries(box: Optional<Mp4Box>): AsyncGenerator<readonly [number, Mp4Box]> {
    if (box === undefined) return;
    const header = await this.prefix(box, 8);
    const expected = header.readUInt32BE(4);
    if (header.readUInt32BE(0) !== 0 || expected > (length(box) - 8) / 8) throw new InvalidMp4();
    let count = 0;
    for await (const entry of this.source.boxes(box.payload + 8, box.end)) {
      count += 1;
      if (count > expected) throw new InvalidMp4();
      yield [count, entry];
    }
    if (count !== expected) throw new InvalidMp4();
  }

  private async hasRegularSamples(table: TrackTable): Promise<boolean> {
    const { stsz, stz2, stco, co64, stsc, stts } = table.boxes;
    const sizeBox = stsz ?? stz2;
    const offsetBox = stco ?? co64;
    if (sizeBox === undefined && offsetBox === undefined && stsc === undefined) {
      await this.checkRegularTiming(stts, 0);
      return false;
    }
    if (
      sizeBox === undefined ||
      offsetBox === undefined ||
      stsc === undefined ||
      (stsz !== undefined && stz2 !== undefined) ||
      (stco !== undefined && co64 !== undefined)
    ) {
      throw new InvalidMp4();
    }

    const sizes = await this.regularSizes(sizeBox);
    await this.checkRegularTiming(stts, sizes.count);
    const offsets = await this.countedRows(offsetBox, offsetBox.type === 'stco' ? 4 : 8);
    const mapping = await this.countedRows(stsc, 12);
    if (offsets.count === 0 && mapping.count === 0 && sizes.count === 0) return false;
    if (mapping.count === 0 || mapping.count > offsets.count) throw new InvalidMp4();

    let index = 0;
    let run = await readChunkRun(mapping, index, table.localDescriptions);
    if (run.firstChunk !== 1) throw new InvalidMp4();
    let next = await nextChunkRun(mapping, index + 1, run, offsets.count, table.localDescriptions);
    let consumed = 0;
    let found = false;
    for (let chunk = 1; chunk <= offsets.count; chunk += 1) {
      if (next !== undefined && next.firstChunk === chunk) {
        index += 1;
        run = next;
        next = await nextChunkRun(mapping, index + 1, run, offsets.count, table.localDescriptions);
      }
      const bytes = await offsets.row(chunk - 1);
      const offset = bytes.length === 4 ? bytes.readUInt32BE(0) : this.offset64(bytes);
      const size = await sampleBytes(sizes, consumed, run.samplesPerChunk, this.source.byteLength);
      consumed += run.samplesPerChunk;
      if (size > 0) {
        if (!run.localDescription) throw new InvalidMp4();
        this.checkMediaRange(offset, size);
        found = true;
      }
    }
    if (consumed !== sizes.count) throw new InvalidMp4();
    return found;
  }

  private async regularSizes(box: Mp4Box): Promise<SampleSizes> {
    const header = await this.prefix(box, 12);
    const count = header.readUInt32BE(8);
    if (header.readUInt32BE(0) !== 0) throw new InvalidMp4();
    if (box.type === 'stsz' && header.readUInt32BE(4) !== 0) {
      if (length(box) !== 12) throw new InvalidMp4();
      return { count, size: header.readUInt32BE(4) };
    }
    const sizeBits = box.type === 'stsz' ? 32 : header.readUInt8(7);
    if (![4, 8, 16, 32].includes(sizeBits) || (box.type === 'stz2' && sizeBits === 32)) {
      throw new InvalidMp4();
    }
    const perRow = sizeBits === 4 ? 2 : 1;
    const rows = this.rows(box, 12, Math.ceil(count / perRow), Math.ceil(sizeBits / 8));
    return { count, rows, sizeBits, sizeOffset: 0 };
  }

  private async checkRegularTiming(box: Optional<Mp4Box>, sampleCount: number): Promise<void> {
    let remaining = sampleCount;
    if (box !== undefined) {
      const rows = await this.countedRows(box, 8);
      let index = 0;
      while (index < rows.count) {
        const page = await rows.pageAt(index);
        for (; index < page.end; index += 1) {
          const count = page.bytes.readUInt32BE((index - page.first) * rows.width);
          if (count > remaining) throw new InvalidMp4();
          remaining -= count;
        }
      }
    }
    if (remaining !== 0) throw new InvalidMp4();
  }

  private async hasFragmentSamples(fragment: Mp4Box): Promise<boolean> {
    let previousEnd = fragment.start;
    let found = false;
    for await (const traf of this.children(fragment, 'fragment')) {
      if (traf.type !== 'traf') continue;
      let header: Optional<FragmentHeader>;
      const runs: Mp4Box[] = [];
      for await (const box of this.children(traf, 'fragment')) {
        if (box.type === 'tfhd') {
          if (header !== undefined) throw new InvalidMp4();
          header = await this.fragmentHeader(box);
        } else if (box.type === 'trun') {
          runs.push(box);
        }
      }
      if (header === undefined || (header.empty && runs.length !== 0)) throw new InvalidMp4();
      const track = this.tracks.get(header.id);
      if (track === undefined) throw new InvalidMp4();
      const defaults = this.defaults.get(header.id);
      const base = header.base ?? (header.baseIsMoof ? fragment.start : previousEnd);
      let end = base;
      for (const box of runs) {
        const run = await this.fragmentRun(box, header.size ?? defaults?.size);
        const offset = run.offset === undefined ? end : base + run.offset;
        const size = await sampleBytes(run.sizes, 0, run.sizes.count, this.source.byteLength);
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > this.source.byteLength) {
          throw new InvalidMp4();
        }
        end = offset + size;
        if (size === 0) continue;
        const description = header.description ?? defaults?.description;
        const table = await this.trackTable(track);
        if (description === undefined || !table.localDescriptions.has(description)) {
          throw new InvalidMp4();
        }
        this.checkMediaRange(offset, size);
        if (track.video) found = true;
      }
      // The next implicit traf base follows this track fragment's data.
      previousEnd = end;
    }
    return found;
  }

  private async fragmentHeader(box: Mp4Box): Promise<FragmentHeader> {
    const bytes = await this.prefix(box, Math.min(length(box), 32));
    if (bytes.length < 8 || bytes.readUInt8(0) !== 0) throw new InvalidMp4();
    const flags = bytes.readUIntBE(1, 3);
    if ((flags & ~0x03003b) !== 0) throw new InvalidMp4();
    const baseBytes = flags & 0x000001 ? 8 : 0;
    const descriptionBytes = flags & 0x000002 ? 4 : 0;
    const durationBytes = flags & 0x000008 ? 4 : 0;
    const sizeBytes = flags & 0x000010 ? 4 : 0;
    const flagBytes = flags & 0x000020 ? 4 : 0;
    if (length(box) !== 8 + baseBytes + descriptionBytes + durationBytes + sizeBytes + flagBytes) {
      throw new InvalidMp4();
    }
    return {
      id: bytes.readUInt32BE(4),
      base: baseBytes === 0 ? undefined : this.offset64(bytes, 8),
      baseIsMoof: (flags & 0x020000) !== 0,
      empty: (flags & 0x010000) !== 0,
      description: descriptionBytes === 0 ? undefined : bytes.readUInt32BE(8 + baseBytes),
      size:
        sizeBytes === 0
          ? undefined
          : bytes.readUInt32BE(8 + baseBytes + descriptionBytes + durationBytes),
    };
  }

  private async fragmentRun(box: Mp4Box, defaultSize: Optional<number>): Promise<FragmentRun> {
    const header = await this.prefix(box, 8);
    const flags = header.readUIntBE(1, 3);
    const version = header.readUInt8(0);
    if ((version !== 0 && version !== 1) || (flags & ~0x000f05) !== 0) throw new InvalidMp4();
    const count = header.readUInt32BE(4);
    const hasOffset = (flags & 0x000001) !== 0;
    const prefixBytes = 8 + (hasOffset ? 4 : 0) + (flags & 0x000004 ? 4 : 0);
    const sizeOffset = flags & 0x000100 ? 4 : 0;
    const sizeBytes = flags & 0x000200 ? 4 : 0;
    const rowBytes =
      sizeOffset + sizeBytes + (flags & 0x000400 ? 4 : 0) + (flags & 0x000800 ? 4 : 0);
    if (length(box) !== prefixBytes + count * rowBytes) throw new InvalidMp4();
    const offset = hasOffset ? (await this.prefix(box, 12)).readInt32BE(8) : undefined;
    const sizes =
      sizeBytes === 0
        ? { count, size: defaultSize }
        : { count, rows: this.rows(box, prefixBytes, count, rowBytes), sizeBits: 32, sizeOffset };
    return { offset, sizes };
  }

  private async countedRows(box: Mp4Box, width: number): Promise<Mp4Rows> {
    const header = await this.prefix(box, 8);
    if (header.readUInt32BE(0) !== 0) throw new InvalidMp4();
    return this.rows(box, 8, header.readUInt32BE(4), width);
  }

  private rows(box: Mp4Box, prefix: number, count: number, width: number): Mp4Rows {
    if (length(box) !== prefix + count * width) throw new InvalidMp4();
    return new Mp4Rows(this.source, box.payload + prefix, count, width);
  }

  private async select(
    parent: Optional<Mp4Box>,
    types: readonly string[],
  ): Promise<Readonly<Record<string, Optional<Mp4Box>>>> {
    const selected: Record<string, Mp4Box> = {};
    if (parent === undefined) return selected;
    for await (const box of this.children(parent)) {
      if (!types.includes(box.type)) continue;
      if (selected[box.type] !== undefined) throw new InvalidMp4();
      selected[box.type] = box;
    }
    return selected;
  }

  private prefix(box: Mp4Box, size: number): Promise<Buffer> {
    if (size > length(box)) throw new InvalidMp4();
    return this.source.read(box.payload, size);
  }

  private children(box: Mp4Box, scope?: 'fragment'): AsyncIterable<Mp4Box> {
    return this.source.boxes(box.payload, box.end, scope);
  }

  private offset64(bytes: Buffer, position = 0): number {
    const offset = bytes.readBigUInt64BE(position);
    if (offset > BigInt(this.source.byteLength)) throw new InvalidMp4();
    return Number(offset);
  }

  private checkMediaRange(start: number, size: number): void {
    // Top-level media payloads are disjoint and sorted by file offset.
    let low = 0;
    let high = this.media.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const box = this.media[middle];
      if (box === undefined) throw new InvalidMp4();
      if (start < box.payload) high = middle;
      else if (start >= box.end) low = middle + 1;
      else {
        if (size > box.end - start) throw new InvalidMp4();
        return;
      }
    }
    throw new InvalidMp4();
  }
}

class Mp4Rows {
  private page: Optional<RowPage>;

  public constructor(
    private readonly source: Mp4Source,
    private readonly start: number,
    public readonly count: number,
    public readonly width: number,
  ) {}

  public async row(index: number): Promise<Buffer> {
    const page = await this.pageAt(index);
    const start = (index - page.first) * this.width;
    return page.bytes.subarray(start, start + this.width);
  }

  public async pageAt(index: number): Promise<RowPage> {
    if (this.page !== undefined && index >= this.page.first && index < this.page.end) {
      return this.page;
    }
    const count = Math.min(this.count - index, Math.floor(16_384 / this.width));
    const bytes = await this.source.read(this.start + index * this.width, count * this.width);
    this.page = { first: index, end: index + count, bytes };
    return this.page;
  }
}

async function sampleBytes(
  sizes: SampleSizes,
  start: number,
  count: number,
  maximum: number,
): Promise<number> {
  if (count > sizes.count - start) throw new InvalidMp4();
  if (count === 0) return 0;
  if (!('rows' in sizes)) {
    if (sizes.size === undefined) throw new InvalidMp4();
    const total = count * sizes.size;
    if (!Number.isSafeInteger(total) || total > maximum) throw new InvalidMp4();
    return total;
  }

  const perRow = sizes.sizeBits === 4 ? 2 : 1;
  const end = start + count;
  let total = 0;
  let index = start;
  while (index < end) {
    const page = await sizes.rows.pageAt(Math.floor(index / perRow));
    const pageEnd = Math.min(end, page.end * perRow);
    for (; index < pageEnd; index += 1) {
      const row = Math.floor(index / perRow) - page.first;
      const offset = row * sizes.rows.width + sizes.sizeOffset;
      if (sizes.sizeBits === 4) {
        const pair = page.bytes.readUInt8(offset);
        total += index % 2 === 0 ? pair >> 4 : pair & 15;
      } else {
        total += page.bytes.readUIntBE(offset, sizes.sizeBits / 8);
      }
    }
    if (total > maximum) throw new InvalidMp4();
  }
  return total;
}

async function readChunkRun(
  mapping: Mp4Rows,
  index: number,
  localDescriptions: ReadonlySet<number>,
): Promise<ChunkRun> {
  const bytes = await mapping.row(index);
  const samplesPerChunk = bytes.readUInt32BE(4);
  if (samplesPerChunk === 0) throw new InvalidMp4();
  return {
    firstChunk: bytes.readUInt32BE(0),
    samplesPerChunk,
    localDescription: localDescriptions.has(bytes.readUInt32BE(8)),
  };
}

async function nextChunkRun(
  mapping: Mp4Rows,
  index: number,
  current: ChunkRun,
  chunks: number,
  localDescriptions: ReadonlySet<number>,
): Promise<Optional<ChunkRun>> {
  if (index === mapping.count) return undefined;
  const next = await readChunkRun(mapping, index, localDescriptions);
  if (next.firstChunk <= current.firstChunk || next.firstChunk > chunks) throw new InvalidMp4();
  return next;
}

function length(box: Mp4Box): number {
  return box.end - box.payload;
}
