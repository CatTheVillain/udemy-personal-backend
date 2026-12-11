import { InvalidMp4, Mp4SampleLayout, type Mp4Box, type Mp4Source } from './mp4-sample-layout';

interface Metadata {
  readonly type: string;
  readonly fields: Buffer;
  readonly children: readonly Metadata[];
}

interface MetadataRead {
  readonly offset: number;
  readonly fields: Buffer;
}

class MetadataSource implements Mp4Source {
  public readonly byteLength: number;
  public readonly roots: readonly Mp4Box[];
  private readonly nested = new Map<number, readonly Mp4Box[]>();
  private readonly metadataReads: MetadataRead[] = [];

  public constructor(metadata: readonly Metadata[]) {
    this.roots = this.place(metadata, 0);
    this.byteLength = this.roots.at(-1)?.end ?? 0;
  }

  public async *boxes(start: number, end: number): AsyncGenerator<Mp4Box> {
    for (const box of this.nested.get(start) ?? []) {
      if (box.end > end) throw new Error('Box exceeds its fixture range.');
      yield box;
    }
  }

  public async read(position: number, length: number): Promise<Buffer> {
    const range = this.metadataReads.find(
      ({ offset, fields }) => position >= offset && position + length <= offset + fields.length,
    );
    if (range === undefined) throw new Error('Read outside the fixture metadata fields.');
    const offset = position - range.offset;
    return range.fields.subarray(offset, offset + length);
  }

  private place(metadata: readonly Metadata[], offset: number): readonly Mp4Box[] {
    let start = offset;
    const boxes = metadata.map(({ type, fields, children }) => {
      const payload = start + 8;
      const childrenStart = payload + fields.length;
      const nested = this.place(children, childrenStart);
      const end = nested.at(-1)?.end ?? childrenStart;
      const box = { type, start, payload, end };
      if (fields.length > 0) this.metadataReads.push({ offset: payload, fields });
      start = end;
      return box;
    });
    if (boxes.length > 0) this.nested.set(offset, boxes);
    return boxes;
  }
}

const blankFields = Buffer.alloc(0);
const durationIsEmpty = 0x010000;
const mediaPayloadOffset = 8;

function field(type: string, fields: Buffer): Metadata {
  return { type, fields, children: [] };
}

function group(
  type: string,
  children: readonly Metadata[],
  fields: Buffer = blankFields,
): Metadata {
  return { type, fields, children };
}

function words(...values: readonly number[]): Buffer {
  const fields = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => fields.writeUInt32BE(value, index * 4));
  return fields;
}

function handler(): Buffer {
  const fields = Buffer.alloc(24);
  fields.write('vide', 8, 'latin1');
  return fields;
}

const visualFields = [
  { name: 'width', offset: 24, value: 320 },
  { name: 'height', offset: 26, value: 240 },
  { name: 'frame count', offset: 40, value: 1 },
] as const;

function track(
  id: number,
  sampleEntryBytes: number,
  withSamples: boolean,
  zeroOffset?: number,
  timedSamples: readonly number[] = [1, 1],
): Metadata {
  const visual = Buffer.alloc(sampleEntryBytes);
  visual.writeUInt16BE(1, 6);
  if (sampleEntryBytes === 78) {
    for (const { offset, value } of visualFields) {
      visual.writeUInt16BE(offset === zeroOffset ? 0 : value, offset);
    }
  }
  const description = group('stsd', [field('avc1', visual)], words(0, 1));
  const sampleTables = withSamples
    ? [
        field('stco', words(0, 1, mediaPayloadOffset)),
        field('stsc', words(0, 1, 1, 2, 1)),
        field('stsz', words(0, 4, 2)),
        field(
          'stts',
          words(
            0,
            timedSamples.length,
            ...timedSamples.flatMap((count, index) => [count, index + 1]),
          ),
        ),
      ]
    : [];
  const data = group('dinf', [group('dref', [field('url ', words(1))], words(0, 1))]);
  const media = group('mdia', [
    field('hdlr', handler()),
    group('minf', [group('stbl', [description, ...sampleTables]), data]),
  ]);
  return group('trak', [field('tkhd', words(0, 0, 0, id)), media]);
}

function check(
  sampleEntryBytes: number,
  emptyFragment?: readonly Metadata[],
  zeroOffset?: number,
  timedSamples?: readonly number[],
): Promise<boolean> {
  // The fixture supplies box boundaries and field reads only.
  const tracks = [track(1, sampleEntryBytes, true, zeroOffset, timedSamples)];
  const fragments: Metadata[] = [];
  if (emptyFragment !== undefined) {
    tracks.push(track(2, 78, false));
    const header = field('tfhd', words(durationIsEmpty, 2));
    fragments.push(group('moof', [group('traf', [header, ...emptyFragment])]));
  }
  const movieMetadata = group('moov', [field('mvhd', Buffer.alloc(100)), ...tracks]);
  const source = new MetadataSource([field('mdat', Buffer.alloc(8)), movieMetadata, ...fragments]);
  const [media, movie, ...fragmentBoxes] = source.roots;
  if (media === undefined || movie === undefined) throw new Error('Missing fixture metadata.');
  return new Mp4SampleLayout(source, [media]).hasVideoSamples(movie, fragmentBoxes);
}

describe('MP4 sample metadata layout', () => {
  it('accepts ordinary samples when multiple timing rows sum to the sample count', async () => {
    await expect(check(78)).resolves.toBe(true);
  });

  it.each([
    { label: 'too few', timedSamples: [1] },
    { label: 'too many', timedSamples: [1, 2] },
  ])('rejects ordinary samples with $label timed samples', async ({ timedSamples }) => {
    await expect(check(78, undefined, undefined, timedSamples)).rejects.toBeInstanceOf(InvalidMp4);
  });

  it.each(visualFields)(
    'rejects a complete AVC visual entry with zero $name',
    async ({ offset }) => {
      await expect(check(78, undefined, offset)).rejects.toBeInstanceOf(InvalidMp4);
    },
  );

  it('rejects an eight-byte visual entry even when its local data reference is present', async () => {
    await expect(check(8)).rejects.toBeInstanceOf(InvalidMp4);
  });

  it('allows a duration-is-empty fragment with no run alongside another track with samples', async () => {
    await expect(check(78, [])).resolves.toBe(true);
  });

  it('rejects an exactly sized zero-count run in a duration-is-empty fragment', async () => {
    await expect(check(78, [field('trun', words(0, 0))])).rejects.toBeInstanceOf(InvalidMp4);
  });
});
