import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { request, type ClientRequest, type IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

import type { INestApplication } from '@nestjs/common';
import { AdvancedConsoleLogger, DataSource } from 'typeorm';

import type { MediaFileKind } from '../../src/modules/media/application/contracts/media-ingest.contracts';
import type { MediaProtectedFileReaderPort } from '../../src/modules/media/application/interfaces/media-protected-file-reader.port';
import { TypeOrmMediaProtectedFileReader } from '../../src/modules/media/infrastructure/persistence/typeorm-media-protected-file-reader';
import type { Mdi003FixtureFile } from '../media/mdi-003.fixture';
import {
  authenticateLearningActor,
  startLearningDatabase,
  type LearningActor,
  type LearningDatabase,
} from './learning.fixture';
import {
  mountMdi006Application,
  seedMdi006ProtectedFile,
  type Mdi006ProtectedFile,
} from './mdi-006-file-delivery.fixture';
import {
  makeMdi006LoadPdf,
  makeMdi006LoadVideo,
  MDI006_MIB,
  MDI006_PDF_LOAD_BYTES,
  MDI006_VIDEO_LOAD_BYTES,
} from './mdi-006-load.fixture';

const READER_APPLICATION = 'mdi006-http-load-read';
const CHUNK_BYTES = 64 * 1024;
const HTTP_DEADLINE_MS = 105_000;
const PAUSE_SAMPLE_MS = 250;
const RELEASE_BOUND_MS = 5_000;

interface LoadCase {
  readonly kind: MediaFileKind;
  readonly bytes: number;
  readonly rate: number;
  readonly seek: number;
  readonly contentType: string;
}

interface CommittedLoadFile {
  readonly committed: Mdi006ProtectedFile;
  readonly fixture: Mdi003FixtureFile;
}

interface Download {
  readonly client: ClientRequest;
  readonly response: IncomingMessage;
}

interface DownloadDigest {
  readonly bytes: number;
  readonly sha256: string;
  readonly elapsedMs: number;
}

interface BodyObservation {
  readonly body: Readable;
  closedAt: number | undefined;
  emittedError: boolean;
}

interface SliceObservation {
  readonly count: number;
  readonly bytes: number;
  readonly maxBytes: number;
}

const LOAD_CASES: readonly LoadCase[] = [
  {
    kind: 'VIDEO',
    bytes: MDI006_VIDEO_LOAD_BYTES,
    rate: 8 * MDI006_MIB,
    seek: 81 * MDI006_MIB + 31,
    contentType: 'video/mp4',
  },
  {
    kind: 'PDF',
    bytes: MDI006_PDF_LOAD_BYTES,
    rate: 3 * MDI006_MIB,
    seek: 13 * MDI006_MIB + 31,
    contentType: 'application/pdf',
  },
];

/** Observes only bounded slice sizes on the dedicated reader pool. No SQL parameters are logged. */
class ReaderProbe extends AdvancedConsoleLogger {
  public readonly bodies: BodyObservation[] = [];
  public slices: SliceObservation = { count: 0, bytes: 0, maxBytes: 0 };
  public maxReadableBytes = 0;

  public override logQuery(sql: string, args?: unknown[]): void {
    if (!sql.includes('pg_catalog.substr(bytes,')) return;
    const size = args?.[2];
    if (typeof size !== 'number') throw new Error('Expected a bounded BYTEA slice argument.');
    this.slices = {
      count: this.slices.count + 1,
      bytes: this.slices.bytes + size,
      maxBytes: Math.max(this.slices.maxBytes, size),
    };
  }

  /** Adds passive event observations without switching the actual body to flowing mode. */
  public trace(actual: MediaProtectedFileReaderPort): MediaProtectedFileReaderPort {
    return {
      inspect: (descriptor) => actual.inspect(descriptor),
      open: async (descriptor, interval) => {
        const result = await actual.open(descriptor, interval);
        if (result.kind === 'OPEN') {
          const observed: BodyObservation = {
            body: result.body,
            closedAt: undefined,
            emittedError: false,
          };
          this.bodies.push(observed);
          result.body.once('error', () => {
            observed.emittedError = true;
          });
          result.body.once('close', () => {
            observed.closedAt = performance.now();
          });
        }
        return result;
      },
    };
  }

  public sample(): void {
    for (const { body } of this.bodies) {
      this.maxReadableBytes = Math.max(this.maxReadableBytes, body.readableLength);
    }
  }

  public reset(): void {
    if (this.bodies.some(({ body }) => !body.closed)) {
      throw new Error('Previous Media body is still open.');
    }
    this.bodies.length = 0;
    this.slices = { count: 0, bytes: 0, maxBytes: 0 };
    this.maxReadableBytes = 0;
  }
}

describe('MDI-006 protected file load on disposable PostgreSQL', () => {
  const probe = new ReaderProbe(false);
  const downloads = new Set<ClientRequest>();
  let database: LearningDatabase;
  let source: DataSource;
  let app: INestApplication;
  let actor: LearningActor;
  let endpoint: URL;
  let files: Readonly<Record<MediaFileKind, CommittedLoadFile>>;

  beforeAll(async () => {
    database = await startLearningDatabase();
    const options = database.source.options;
    if (options.type !== 'postgres' || options.host !== '127.0.0.1') {
      throw new Error('Expected the disposable loopback PostgreSQL data source.');
    }
    source = new DataSource({
      ...options,
      applicationName: READER_APPLICATION,
      connectTimeoutMS: 2000,
      poolSize: 3,
      logger: probe,
    });
    await source.initialize();
    const reader = new TypeOrmMediaProtectedFileReader(source);
    app = await mountMdi006Application(database, () => probe.trace(reader), {
      write: () => undefined,
    });
    await app.listen(0, '127.0.0.1');
    endpoint = new URL(await app.getUrl());
    if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || !endpoint.port) {
      throw new Error('Expected the isolated loopback HTTP listener.');
    }
    actor = await authenticateLearningActor(app, database.source);
    const video = makeMdi006LoadVideo();
    const pdf = makeMdi006LoadPdf();
    files = {
      VIDEO: {
        fixture: video,
        committed: await seedMdi006ProtectedFile(database, actor.id, video),
      },
      PDF: { fixture: pdf, committed: await seedMdi006ProtectedFile(database, actor.id, pdf) },
    };
  });

  afterEach(() => {
    for (const client of downloads) client.destroy();
    downloads.clear();
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      try {
        if (source?.isInitialized) await source.destroy();
      } finally {
        await database?.close();
        jest.restoreAllMocks();
      }
    }
  });

  test.each(LOAD_CASES)(
    'serves paced whole $kind and exact distant range with bounded reads',
    async (scenario) => {
      const { committed, fixture } = files[scenario.kind];
      expect(fixture.byteLength).toBe(scenario.bytes);
      expect(committed.descriptor).toMatchObject({
        contentKind: scenario.kind,
        byteLength: fixture.byteLength,
        sha256: fixture.sha256,
      });
      probe.reset();
      const whole = await open(committed);
      expectWire(whole.response, 200, scenario.contentType, fixture.byteLength);
      const first = await firstChunk(whole.response);
      const paused = await awaitBackpressure(database, probe, fixture.byteLength);
      const initialMemory = process.memoryUsage().arrayBuffers;
      const total = await digest(whole.response, first, scenario.rate, probe);
      expect(whole.response.complete).toBe(true);
      expect(total).toMatchObject({ bytes: fixture.byteLength, sha256: fixture.sha256 });
      expect(total.elapsedMs).toBeGreaterThanOrEqual((fixture.byteLength / scenario.rate) * 950);
      await awaitReleased(database, probe);
      expectBounded(probe, total.bytes);
      const memoryDelta = process.memoryUsage().arrayBuffers - initialMemory;
      process.stdout.write(
        `MDI-006 ${scenario.kind} whole bytes=${total.bytes} bodyMs=${total.elapsedMs} rateMiBps=${(total.bytes / MDI006_MIB / (total.elapsedMs / 1000)).toFixed(2)} sha256=${total.sha256} stalledAtSliceBytes=${paused} slices=${probe.slices.count} maxSliceBytes=${probe.slices.maxBytes} maxSampledReadableBytes=${probe.maxReadableBytes} postTransferArrayBufferDelta=${memoryDelta}\n`,
      );

      probe.reset();
      const end = scenario.seek + 8 * CHUNK_BYTES + 137;
      const expected = fixture.bytes.subarray(scenario.seek, end + 1);
      const range = await open(committed, `bytes=${scenario.seek}-${end}`);
      expectWire(range.response, 206, scenario.contentType, expected.length);
      expect(range.response.headers['accept-ranges']).toBe('bytes');
      expect(range.response.headers['content-range']).toBe(
        `bytes ${scenario.seek}-${end}/${fixture.byteLength}`,
      );
      const partial = await digest(range.response, Buffer.alloc(0), 0, probe);
      expect(range.response.complete).toBe(true);
      expect(partial).toMatchObject({
        bytes: expected.length,
        sha256: createHash('sha256').update(expected).digest('hex'),
      });
      await awaitReleased(database, probe);
      expectBounded(probe, partial.bytes);
      process.stdout.write(
        `MDI-006 ${scenario.kind} seek start=${scenario.seek} end=${end} bytes=${partial.bytes} bodyMs=${partial.elapsedMs} sha256=${partial.sha256} slices=${probe.slices.count}\n`,
      );
    },
  );

  test('bounds active reader slots and releases a real paused connection on abort and deadline', async () => {
    probe.reset();
    const { committed, fixture } = files.VIDEO;
    const expiring = await open(committed);
    expectWire(expiring.response, 200, 'video/mp4', fixture.byteLength);
    const expiringFirst = await firstChunk(expiring.response);
    const expiryStarted = performance.now();
    await awaitBackpressure(database, probe, fixture.byteLength);
    const aborting = await open(committed);
    expectWire(aborting.response, 200, 'video/mp4', fixture.byteLength);
    await firstChunk(aborting.response);
    await eventually(async () => (await readerTransactions(database)) === 2, RELEASE_BOUND_MS);
    const overloaded = await open(committed, 'bytes=0-63');
    expect(overloaded.response.statusCode).toBe(503);
    expect(overloaded.response.headers['content-range']).toBeUndefined();
    await assertOverloadProblem(overloaded.response);
    expect(await readerTransactions(database)).toBe(2);
    expect(probe.bodies).toHaveLength(2);
    const [expiryBody, abortBody] = probe.bodies;
    if (expiryBody === undefined || abortBody === undefined)
      throw new Error('Expected two open bodies.');

    const abortStarted = performance.now();
    aborting.client.destroy();
    await eventually(
      async () => abortBody.body.closed && (await readerTransactions(database)) === 1,
      RELEASE_BOUND_MS,
    );
    expect(aborting.response.complete).toBe(false);
    const abortMs = Math.round(performance.now() - abortStarted);
    await verifyReuse(committed, fixture);
    expect(await readerTransactions(database)).toBe(1);
    expect(expiryBody.body.closed).toBe(false);

    await eventually(
      async () => expiryBody.body.closed && (await readerTransactions(database)) === 0,
      82_000,
    );
    const observedExpiryMs = Math.round((expiryBody.closedAt ?? 0) - expiryStarted);
    expect(expiryBody.emittedError).toBe(true);
    expect(observedExpiryMs).toBeGreaterThan(65_000);
    expect(observedExpiryMs).toBeLessThan(80_000);
    await expect(digest(expiring.response, expiringFirst, 0, probe)).rejects.toThrow();
    expect(expiring.response.complete).toBe(false);
    await verifyReuse(committed, fixture);
    await awaitReleased(database, probe);
    process.stdout.write(
      `MDI-006 slots=2 thirdRequest=503 abortReleaseMs=${abortMs} deadlineBodyCloseMs=${observedExpiryMs} traceMaxSliceBytes=${probe.slices.maxBytes} finalReaderTransactions=0 reuse=after-abort,after-deadline\n`,
    );
  });

  async function open(committed: Mdi006ProtectedFile, range?: string): Promise<Download> {
    const target = new URL(committed.path, endpoint);
    if (target.origin !== endpoint.origin) throw new Error('Expected owned loopback URL.');
    return new Promise<Download>((resolve, reject) => {
      const client = request(
        target,
        {
          agent: false,
          signal: AbortSignal.timeout(HTTP_DEADLINE_MS),
          headers: { Cookie: actor.cookie, ...(range === undefined ? {} : { Range: range }) },
        },
        (response) => {
          // A paused observer acknowledges runtime transport errors without consuming data.
          response.on('error', () => undefined);
          resolve({ client, response });
        },
      );
      downloads.add(client);
      client.once('close', () => downloads.delete(client));
      client.once('error', reject);
      client.end();
    });
  }

  async function verifyReuse(
    committed: Mdi006ProtectedFile,
    fixture: Mdi003FixtureFile,
  ): Promise<void> {
    const download = await open(committed, 'bytes=0-63');
    expectWire(download.response, 206, 'video/mp4', 64);
    const digested = await digest(download.response, Buffer.alloc(0), 0, probe);
    expect(download.response.complete).toBe(true);
    expect(digested).toMatchObject({
      bytes: 64,
      sha256: createHash('sha256').update(fixture.bytes.subarray(0, 64)).digest('hex'),
    });
  }
});

async function firstChunk(response: IncomingMessage): Promise<Buffer> {
  if (response.readableLength === 0) {
    await once(response, 'readable', { signal: AbortSignal.timeout(10_000) });
  }
  const chunk: unknown = response.read();
  if (!Buffer.isBuffer(chunk) || chunk.length === 0)
    throw new Error('Expected protected body bytes before pausing.');
  return chunk;
}

async function digest(
  response: IncomingMessage,
  first: Buffer,
  rate: number,
  probe: ReaderProbe,
): Promise<DownloadDigest> {
  const start = performance.now();
  const hash = createHash('sha256').update(first);
  let bytes = first.length;
  for await (const chunk of response) {
    if (!Buffer.isBuffer(chunk)) throw new Error('Expected raw protected file bytes.');
    bytes += chunk.length;
    hash.update(chunk);
    probe.sample();
    if (rate > 0) {
      const remaining = (bytes * 1000) / rate - (performance.now() - start);
      if (remaining >= 1) await delay(remaining);
    }
  }
  return { bytes, sha256: hash.digest('hex'), elapsedMs: Math.round(performance.now() - start) };
}

async function readerTransactions(database: LearningDatabase): Promise<number> {
  const [row] = await database.source.query<{ readonly count: number }[]>(
    `SELECT count(*)::integer AS count FROM pg_stat_activity
     WHERE datname = current_database() AND application_name = $1 AND xact_start IS NOT NULL`,
    [READER_APPLICATION],
  );
  if (row === undefined) throw new Error('Expected the reader transaction observer result.');
  return row.count;
}

async function awaitBackpressure(
  database: LearningDatabase,
  probe: ReaderProbe,
  byteLength: number,
): Promise<number> {
  await eventually(async () => {
    if ((await readerTransactions(database)) === 0 || probe.slices.count === 0) return false;
    const before = probe.slices.count;
    await delay(PAUSE_SAMPLE_MS);
    probe.sample();
    return probe.slices.count === before && (await readerTransactions(database)) > 0;
  }, RELEASE_BOUND_MS);
  expect(probe.slices.bytes).toBeLessThan(byteLength / 2);
  expect(probe.maxReadableBytes).toBeGreaterThan(0);
  return probe.slices.bytes;
}

async function awaitReleased(database: LearningDatabase, probe: ReaderProbe): Promise<void> {
  await eventually(
    async () =>
      probe.bodies.every(({ body }) => body.closed) && (await readerTransactions(database)) === 0,
    RELEASE_BOUND_MS,
  );
}

async function eventually(check: () => Promise<boolean>, periodMs: number): Promise<void> {
  const deadline = performance.now() + periodMs;
  do {
    if (await check()) return;
    await delay(40);
  } while (performance.now() < deadline);
  throw new Error(`Expected an observed local reader state within ${periodMs} ms.`);
}

function expectWire(
  response: IncomingMessage,
  status: number,
  contentType: string,
  length: number,
): void {
  expect(response.statusCode).toBe(status);
  expect(response.headers['content-type']).toBe(contentType);
  expect(response.headers['content-length']).toBe(String(length));
  expect(response.headers['content-disposition']).toMatch(/^attachment(?:;|$)/u);
  expect(response.headers['cache-control']).toBe('private, no-store');
  expect(response.headers.location).toBeUndefined();
}

function expectBounded(probe: ReaderProbe, bytes: number): void {
  expect(probe.slices.count).toBe(Math.ceil(bytes / CHUNK_BYTES));
  expect(probe.slices.bytes).toBe(bytes);
  expect(probe.slices.maxBytes).toBeLessThanOrEqual(CHUNK_BYTES);
  expect(probe.maxReadableBytes).toBeLessThanOrEqual(CHUNK_BYTES);
}

async function assertOverloadProblem(response: IncomingMessage): Promise<void> {
  expect(response.headers['content-type']).toMatch(/^application\/problem\+json/u);
  let raw = '';
  for await (const chunk of response) {
    if (!Buffer.isBuffer(chunk) || raw.length + chunk.length > 4096) {
      throw new Error('Expected a short overload Problem Details body.');
    }
    raw += chunk.toString('utf8');
  }
  const body: unknown = JSON.parse(raw);
  expect(body).toMatchObject({ status: 503, code: 'LESSON_RANGE_UNAVAILABLE' });
}
