import { createHash } from 'node:crypto';

import type { MediaFileKind } from '../../src/modules/media/application/contracts/media-ingest.contracts';

export interface Mdi003FixtureFile {
  readonly bytes: Buffer;
  readonly byteLength: number;
  readonly kind: MediaFileKind;
  readonly sha256: string;
}

export const MDI003_PDF_FIXTURE: Mdi003FixtureFile = fixture(
  'PDF',
  'JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCA5NiA5Nl0gL1Jlc291cmNlcyA8PCA+PiAvQ29udGVudHMgNCAwIFIgPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCAzNSA+PgpzdHJlYW0KMC4xNSAwLjM1IDAuNjUgcmcKMTYgMTYgNjQgNjQgcmUgZgplbmRzdHJlYW0KZW5kb2JqCnhyZWYKMCA1CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAwOSAwMDAwMCBuIAowMDAwMDAwMDU4IDAwMDAwIG4gCjAwMDAwMDAxMTUgMDAwMDAgbiAKMDAwMDAwMDIxNyAwMDAwMCBuIAp0cmFpbGVyCjw8IC9TaXplIDUgL1Jvb3QgMSAwIFIgPj4Kc3RhcnR4cmVmCjMwMQolJUVPRgo=',
  'f157a13c779eebed9edfa228c4e9d10d777a2489b5d3e49df5f9fadf86a0eca2',
);

function fixture(kind: MediaFileKind, base64: string, sha256: string): Mdi003FixtureFile {
  const bytes = Buffer.from(base64, 'base64');
  if (createHash('sha256').update(bytes).digest('hex') !== sha256)
    throw new Error('MDI-003 fixture digest changed unexpectedly.');
  return { bytes, byteLength: bytes.length, kind, sha256 };
}
