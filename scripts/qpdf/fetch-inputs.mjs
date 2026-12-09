import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

async function download(input, directory) {
  const fetchOptions = { signal: AbortSignal.timeout(120_000) };
  const primary = await fetch(input.url, fetchOptions);
  const archived = input.snapshot && (primary.status === 404 || primary.status === 410);
  if (archived) {
    await primary.body?.cancel();
  }
  const response = archived ? await fetch(input.snapshot, fetchOptions) : primary;
  if (!response.ok || !response.body || new URL(response.url).protocol !== 'https:') {
    throw new Error(
      'Could not fetch locked input ' + input.file + ' (HTTP ' + response.status + ')',
    );
  }

  const digest = createHash('sha256');
  let size = 0;
  const check = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > input.bytes) {
        callback(new Error('Locked input exceeds expected size: ' + input.file));
        return;
      }
      digest.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(
    response.body,
    check,
    createWriteStream(join(directory, input.file), { flags: 'wx' }),
  );
  if (size !== input.bytes || digest.digest('hex') !== input.sha256) {
    throw new Error('Locked input size or SHA-256 mismatch: ' + input.file);
  }
}

function assertDigest(content, expected, name) {
  if (createHash('sha256').update(content).digest('hex') !== expected) {
    throw new Error('Build input SHA-256 mismatch: ' + name);
  }
}

const manifest = JSON.parse(await readFile('manifest.json', 'utf8'));
for (const [path, digest] of Object.entries(manifest.inputSha256)) {
  assertDigest(await readFile(path), digest, path);
}

const packages = JSON.parse(await readFile('toolchain-debs.lock.json', 'utf8'));
if (packages.length !== 76 || new Set(packages.map(({ file }) => file)).size !== 76) {
  throw new Error('Expected 76 distinct locked Debian archives');
}
const packageReceipt = packages.map(({ file, sha256 }) => sha256 + '  ' + file + '\n').join('');
assertDigest(packageReceipt, manifest.generatedPackageReceiptSha256, 'toolchain-debs.sha256');
const preimages = Object.entries(manifest.sourcePreimageSha256)
  .map(([file, digest]) => digest + '  ' + file + '\n')
  .join('');

await mkdir('/input');
await mkdir('/packages');
await mkdir('/checks');
await writeFile('/checks/toolchain-debs.sha256', packageReceipt, { flag: 'wx' });
await writeFile('/checks/source-preimages.sha256', preimages, { flag: 'wx' });
await download(manifest.source, '/input');
for (let offset = 0; offset < packages.length; offset += 8) {
  const batch = packages.slice(offset, offset + 8);
  await Promise.all(batch.map((input) => download(input, '/packages')));
}
