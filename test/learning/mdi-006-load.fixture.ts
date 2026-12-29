import { createHash } from 'node:crypto';

import type { MediaFileKind } from '../../src/modules/media/application/contracts/media-ingest.contracts';
import { ORDINARY_VIDEO } from '../fixtures/catalog-media-mp4.fixture';
import type { Mdi003FixtureFile } from '../media/mdi-003.fixture';

export const MDI006_MIB = 1024 * 1024;
export const MDI006_VIDEO_LOAD_BYTES = 100 * MDI006_MIB;
export const MDI006_PDF_LOAD_BYTES = 20 * MDI006_MIB;

/** The original synthetic video track remains intact. A legal trailing free box supplies bounded-test bytes. */
export function makeMdi006LoadVideo(): Mdi003FixtureFile {
  const bytes = Buffer.alloc(MDI006_VIDEO_LOAD_BYTES);
  ORDINARY_VIDEO.copy(bytes);
  const box = bytes.subarray(ORDINARY_VIDEO.length);
  box.writeUInt32BE(box.length);
  box.write('free', 4, 'ascii');
  fillDeterministicBytes(box.subarray(8));
  const kinds: string[] = [];
  for (let offset = 0; offset < bytes.length;) {
    if (offset + 8 > bytes.length) throw new Error('Expected an MP4 box header.');
    const size = bytes.readUInt32BE(offset);
    if (size < 8 || size > bytes.length - offset) throw new Error('Invalid MP4 box length.');
    kinds.push(bytes.toString('ascii', offset + 4, offset + 8));
    offset += size;
  }
  if (
    kinds[0] !== 'ftyp' ||
    !kinds.includes('moov') ||
    !kinds.includes('mdat') ||
    kinds.at(-1) !== 'free' ||
    !bytes.subarray(0, ORDINARY_VIDEO.length).equals(ORDINARY_VIDEO)
  ) {
    throw new Error('Expected the source video and trailing free box.');
  }
  return fixture('VIDEO', bytes);
}

/** One page paints a large uncompressed grayscale image, with byte-addressed classic xref. */
export function makeMdi006LoadPdf(): Mdi003FixtureFile {
  const width = 4096;
  const height = 5119;
  const pixelCount = width * height;
  const paint = 'q\n96 0 0 96 0 0 cm\n/Im0 Do\nQ\n';
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 96 96] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>\nendobj\n',
    `4 0 obj\n<< /Length ${paint.length} >>\nstream\n${paint}endstream\nendobj\n`,
    `5 0 obj\n<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ${pixelCount} >>\nstream\n`,
  ];
  const bytes = Buffer.alloc(MDI006_PDF_LOAD_BYTES);
  let offset = bytes.write('%PDF-1.4\n%\xC2\xA9\xC2\xA9\n', 0, 'latin1');
  const offsets: number[] = [];
  for (const object of objects) {
    offsets.push(offset);
    offset += bytes.write(object, offset, 'ascii');
  }

  fillDeterministicBytes(bytes.subarray(offset, offset + pixelCount));
  offset += pixelCount;
  offset += bytes.write('\nendstream\nendobj\n', offset, 'ascii');
  const xref =
    'xref\n0 6\n0000000000 65535 f \n' +
    offsets.map((start) => `${String(start).padStart(10, '0')} 00000 n \n`).join('');
  const trailer = 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n';
  const trailerEnd = '\n%%EOF\n';
  const xrefOffset = bytes.length - xref.length - trailer.length - trailerEnd.length - 8;
  if (xrefOffset - offset < 2 || String(xrefOffset).length !== 8) {
    throw new Error('Invalid PDF padding or xref position.');
  }
  // The unused span is a syntactically valid comment, outside the image stream.
  bytes.fill(0x20, offset, xrefOffset);
  bytes[offset] = 0x25;
  bytes[xrefOffset - 1] = 0x0a;
  const ending = `${xref}${trailer}${xrefOffset}${trailerEnd}`;
  if (bytes.write(ending, xrefOffset, 'ascii') !== ending.length) {
    throw new Error('Incomplete PDF xref.');
  }
  for (const [index, start] of offsets.entries()) {
    const objectHeader = `${index + 1} 0 obj`;
    if (bytes.toString('ascii', start, start + objectHeader.length) !== objectHeader) {
      throw new Error('PDF xref does not address its object.');
    }
  }
  return fixture('PDF', bytes);
}

function fillDeterministicBytes(bytes: Buffer): void {
  // Vary neighboring and distant byte windows without building a second large buffer.
  let state = 0x26ce0137;
  let offset = 0;
  for (; offset + 4 <= bytes.length; offset += 4) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    bytes.writeUInt32LE(state >>> 0, offset);
  }
  for (let shift = 0; offset < bytes.length; offset++, shift += 8) {
    bytes[offset] = (state >>> shift) & 0xff;
  }
}

function fixture(kind: MediaFileKind, bytes: Buffer): Mdi003FixtureFile {
  return {
    kind,
    bytes,
    byteLength: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}
