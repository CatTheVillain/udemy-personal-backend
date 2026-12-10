import {
  FRAGMENTED_VIDEO,
  ORDINARY_VIDEO,
} from '../../../../../test/fixtures/catalog-media-mp4.fixture';
import { Mp4StructureValidator } from './mp4-structure-validator';

function uninterruptedFragmentedVideo(seconds: number): Buffer {
  // The one-second encoded fixture starts its moof at 768 and optional mfra index at 1493.
  const initialization = FRAGMENTED_VIDEO.subarray(0, 768);
  const encodedFragment = FRAGMENTED_VIDEO.subarray(768, 1493);
  const fragments = Array.from({ length: seconds }, (_, index) => {
    const fragment = Buffer.from(encodedFragment);
    fragment.writeUInt32BE(index + 1, 20); // mfhd sequence_number
    fragment.writeBigUInt64BE(BigInt(index) * 16_384n, 72); // tfdt, 16,384 ticks per second
    return fragment;
  });
  return Buffer.concat([initialization, ...fragments]);
}

async function accepts(bytes: Buffer): Promise<boolean> {
  return new Mp4StructureValidator().accepts(
    {
      byteLength: bytes.length,
      read: (position: number, length: number) =>
        Promise.resolve(bytes.subarray(position, position + length)),
    },
    new AbortController().signal,
  );
}

describe('MP4 structure validation', () => {
  it.each([
    ['ordinary', ORDINARY_VIDEO],
    ['short fragmented', FRAGMENTED_VIDEO],
  ])('accepts the %s clip', async (_label, bytes) => {
    await expect(accepts(bytes)).resolves.toBe(true);
  });

  it('accepts a continuous 40-minute fragmented clip', async () => {
    await expect(accepts(uninterruptedFragmentedVideo(40 * 60))).resolves.toBe(true);
  });
});
