import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';
import { Readable, Transform } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

import { DataSource } from 'typeorm';

import type { MediaFileEffectStage } from '../../src/modules/media/application/contracts/media-file-effects.contracts';
import type { MediaFileKind } from '../../src/modules/media/application/contracts/media-ingest.contracts';
import type {
  MediaProtectedFileDescriptor,
  MediaProtectedFileOpenResult,
  MediaProtectedFileReaderPort,
} from '../../src/modules/media/application/interfaces/media-protected-file-reader.port';
import type { MediaSourceIngressPort } from '../../src/modules/media/application/interfaces/media-source-ingress.port';
import { TypeOrmMediaFileFinalizationComposer } from '../../src/modules/media/infrastructure/composition/typeorm-media-file-finalization-composer';
import { TypeOrmMediaProtectedFileReader } from '../../src/modules/media/infrastructure/persistence/typeorm-media-protected-file-reader';
import {
  type MediaTestDatabase,
  makeMediaDraft,
  readAdmittedFixture,
  startMediaTestDatabase,
} from './mdi-001.fixture';
import { type Mdi003FixtureFile, MDI003_PDF_FIXTURE } from './mdi-003.fixture';

interface CommittedFile {
  readonly descriptor: MediaProtectedFileDescriptor;
  readonly writeOperationKey: string;
}

interface ReadyAndWriteEvidence {
  readonly receiptId: string;
  readonly objectIdentity: string;
  readonly receiptDigest: string;
  readonly receiptLength: number;
  readonly writeOperationKey: string;
  readonly bytes: Buffer;
}

interface ReaderSession {
  readonly pid: number;
  readonly query: string;
  readonly inTransaction: boolean;
}

interface RelayConnection {
  readonly client: Socket;
  readonly upstream: Socket;
  withholding: boolean;
  withheldBytes: number;
  peerClosed: boolean;
}

interface ReaderFaultLab {
  readonly observer: DataSource;
  readonly applicationName: string;
  readonly connections: readonly RelayConnection[];
  open(
    descriptor: MediaProtectedFileDescriptor,
    range?: typeof INTERVAL,
  ): Promise<MediaProtectedFileOpenResult>;
}

const READER_SESSION = 'mdi006-protected-file-reader';
const INTERVAL = { start: 7, end: 29 };
const UNAVAILABLE = { kind: 'UNAVAILABLE' } as const;
const OBJECT_ABSENT = { kind: 'OBJECT_ABSENT' } as const;
const VIDEO_FIXTURE = syntheticVideoFixture();

describe('MDI-006 PostgreSQL protected reader', () => {
  let database: MediaTestDatabase;
  let readerSource: DataSource;
  let reader: MediaProtectedFileReaderPort;
  let files: Readonly<Record<MediaFileKind, CommittedFile>>;

  beforeAll(async () => {
    database = await startMediaTestDatabase();
    const options = database.source.options;
    if (options.type !== 'postgres')
      throw new Error('Expected the isolated PostgreSQL data source.');
    readerSource = new DataSource({
      ...options,
      connectTimeoutMS: 2000,
      applicationName: READER_SESSION,
    });
    await readerSource.initialize();
    reader = new TypeOrmMediaProtectedFileReader(readerSource);
    files = {
      VIDEO: await finalizeFile(database, VIDEO_FIXTURE),
      PDF: await finalizeFile(database, MDI003_PDF_FIXTURE),
    };
  });

  afterAll(async () => {
    try {
      if (readerSource?.isInitialized) await readerSource.destroy();
    } finally {
      await database?.close();
    }
  });

  test.each([VIDEO_FIXTURE, MDI003_PDF_FIXTURE])(
    'serves exact committed $kind bytes, whole and by inclusive interval',
    async (fixture) => {
      const { descriptor } = files[fixture.kind];
      await expect(reader.inspect(descriptor)).resolves.toEqual({
        kind: 'READY',
        byteLength: fixture.byteLength,
        wholeSupported: true,
        rangeSupported: true,
      });
      await expectBytes(await reader.open(descriptor), fixture.bytes);
      await expectBytes(
        await reader.open(descriptor, INTERVAL),
        fixture.bytes.subarray(INTERVAL.start, INTERVAL.end + 1),
      );
      expect(await readerTransactions(database)).toBe(0);
    },
  );

  test('rejects a descriptor bearing another real generation receipt', async () => {
    const expected = files.VIDEO.descriptor;
    const wrong = { ...expected, receiptId: files.PDF.descriptor.receiptId };
    expect(wrong.receiptId).not.toBe(expected.receiptId);
    await expect(reader.inspect(wrong)).resolves.toEqual(UNAVAILABLE);
    await expectNoBody(await reader.open(wrong, INTERVAL), 'UNAVAILABLE');
    await expectBytes(await reader.open(expected, INTERVAL), VIDEO_FIXTURE.bytes.subarray(7, 30));
  });

  test('rejects a byte row severed from the exact committed WRITE predecessor', async () => {
    const { descriptor, writeOperationKey } = files.PDF;
    await expect(reader.inspect(descriptor)).resolves.toMatchObject({ kind: 'READY' });
    const wrongKey = createHash('sha256').update('mdi006 wrong predecessor control').digest('hex');
    expect(wrongKey).not.toBe(writeOperationKey);
    try {
      const changed = await database.observer.query<{ operation_key: string }[]>(
        `UPDATE ${database.schema}.media_file_effect_bytes SET operation_key=$2
         WHERE generation_id=$1 AND operation_key=$3 RETURNING operation_key`,
        [descriptor.generationId, wrongKey, writeOperationKey],
      );
      expect(changed).toEqual([[{ operation_key: wrongKey }], 1]);
      await expect(reader.inspect(descriptor)).resolves.toEqual(UNAVAILABLE);
      await expectNoBody(await reader.open(descriptor, INTERVAL), 'UNAVAILABLE');
    } finally {
      await database.observer.query(
        `UPDATE ${database.schema}.media_file_effect_bytes SET operation_key=$2 WHERE generation_id=$1`,
        [descriptor.generationId, writeOperationKey],
      );
    }
    await expect(reader.inspect(descriptor)).resolves.toMatchObject({ kind: 'READY' });
  });

  test('verifies the whole object again on range open after same-length corruption outside the range', async () => {
    const { descriptor } = files.VIDEO;
    await expect(reader.inspect(descriptor)).resolves.toMatchObject({ kind: 'READY' });
    try {
      await replaceLastByte(database, descriptor);
      await expectNoBody(await reader.open(descriptor, INTERVAL), 'UNAVAILABLE');
      await expect(reader.inspect(descriptor)).resolves.toEqual(UNAVAILABLE);
    } finally {
      await restoreBytes(database, descriptor, VIDEO_FIXTURE.bytes);
    }
    await expectBytes(await reader.open(descriptor, INTERVAL), VIDEO_FIXTURE.bytes.subarray(7, 30));
  });

  test('returns typed absence when the exact finalized object has lost its bytes', async () => {
    const { descriptor } = await finalizeFile(database, MDI003_PDF_FIXTURE);
    await expect(reader.inspect(descriptor)).resolves.toMatchObject({ kind: 'READY' });
    const deleted = await database.observer.query<{ generation_id: string }[]>(
      `DELETE FROM ${database.schema}.media_file_effect_bytes WHERE generation_id=$1 RETURNING generation_id`,
      [descriptor.generationId],
    );
    expect(deleted).toEqual([[{ generation_id: descriptor.generationId }], 1]);
    await expect(reader.inspect(descriptor)).resolves.toEqual(OBJECT_ABSENT);
    await expectNoBody(await reader.open(descriptor), 'OBJECT_ABSENT');
  });

  test('reads from the validated snapshot after a concurrent commit changes the stored bytes', async () => {
    const { descriptor } = files.VIDEO;
    const opened = await reader.open(descriptor);
    if (opened.kind !== 'OPEN')
      throw new Error(`Expected an open reader, received ${opened.kind}.`);
    try {
      await replaceLastByte(database, descriptor);
      await expectBytes(opened, VIDEO_FIXTURE.bytes);
      expect(await readerTransactions(database)).toBe(0);
    } finally {
      if (!opened.body.closed) await closeBody(opened.body);
      await restoreBytes(database, descriptor, VIDEO_FIXTURE.bytes);
    }
  });

  test('releases a live transaction when an opened body is destroyed before consumption', async () => {
    const { descriptor } = files.PDF;
    const opened = await reader.open(descriptor);
    if (opened.kind !== 'OPEN')
      throw new Error(`Expected an open reader, received ${opened.kind}.`);
    try {
      expect(await readerTransactions(database)).toBe(1);
    } finally {
      await closeBody(opened.body);
    }
    expect(await readerTransactions(database)).toBe(0);
    await expectBytes(await reader.open(descriptor), MDI003_PDF_FIXTURE.bytes);
  });

  test('retires both connections when PostgreSQL responses stall during transaction setup', async () => {
    await withReaderFaultLab(database, async (lab) => {
      const [video, pdf] = await openPair(lab, files);
      const original = await readerSessions(lab);
      expect(original.map((session) => session.inTransaction)).toEqual([true, true]);
      await readPair(video, pdf);
      const faulted = withholdResponses(lab);

      const outstanding = Promise.all([
        lab.open(files.VIDEO.descriptor),
        lab.open(files.PDF.descriptor, INTERVAL),
      ]);
      await Promise.all([
        expectWithheldQueries(lab, faulted, 'START TRANSACTION'),
        expect(within(outstanding, 10_000, 'Setup outcomes')).resolves.toEqual([
          UNAVAILABLE,
          UNAVAILABLE,
        ]),
      ]);
      await expectRetirementAndReuse(lab, files, faulted, original);
    });
  });

  test('retires both connections and fails the bodies when PostgreSQL slice responses stall', async () => {
    await withReaderFaultLab(database, async (lab) => {
      const [video, pdf] = await openPair(lab, files);
      const original = await readerSessions(lab);
      expect(original.map((session) => session.inTransaction)).toEqual([true, true]);
      const faulted = withholdResponses(lab);

      const stopped = Promise.all([observeFailedRead(video), observeFailedRead(pdf)]);
      await Promise.all([
        expectWithheldQueries(lab, faulted, 'SELECT pg_catalog.substr'),
        expect(within(stopped, 7_000, 'Stalled slice bodies')).resolves.toEqual([
          { received: 0, failure: expect.any(Error), closed: true },
          { received: 0, failure: expect.any(Error), closed: true },
        ]),
      ]);
      await expectRetirementAndReuse(lab, files, faulted, original);
    });
  });
});

async function withReaderFaultLab(
  database: MediaTestDatabase,
  run: (lab: ReaderFaultLab) => Promise<void>,
): Promise<void> {
  const options = database.source.options;
  if (options.type !== 'postgres' || options.host !== '127.0.0.1' || options.port === undefined) {
    throw new Error('Expected the owned loopback PostgreSQL fixture.');
  }
  const { port } = options;
  const connections: RelayConnection[] = [];
  const server = createServer((client) => {
    const upstream = createConnection({ host: '127.0.0.1', port });
    const connection: RelayConnection = {
      client,
      upstream,
      withholding: false,
      withheldBytes: 0,
      peerClosed: false,
    };
    connections.push(connection);
    const responses = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        if (connection.withholding) {
          connection.withheldBytes += chunk.length;
          callback();
          return;
        }
        callback(null, chunk);
      },
    });
    client.pipe(upstream);
    upstream.pipe(responses).pipe(client, { end: false });
    client.on('error', () => client.destroy());
    upstream.on('error', () => upstream.destroy());
    client.once('close', () => {
      connection.peerClosed = true;
      responses.destroy();
      upstream.destroy();
    });
    upstream.once('close', () => {
      if (!connection.withholding) client.destroy();
    });
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('Expected a local relay port.');

  const applicationName = `mdi006-fault-${randomUUID()}`;
  const source = new DataSource({
    ...options,
    port: address.port,
    applicationName,
    connectTimeoutMS: 2_000,
    poolSize: 2,
  });
  const bodies = new Set<Readable>();
  try {
    await source.initialize();
    const reader = new TypeOrmMediaProtectedFileReader(source);
    await run({
      observer: database.observer,
      applicationName,
      connections,
      open: async (descriptor, range) => {
        const result = await reader.open(descriptor, range);
        if (result.kind === 'OPEN') {
          bodies.add(result.body);
          result.body.once('close', () => bodies.delete(result.body));
        }
        return result;
      },
    });
  } finally {
    const serverClosed = once(server, 'close');
    server.close();
    for (const { client, upstream } of connections) {
      client.destroy();
      upstream.destroy();
    }
    for (const body of bodies) body.destroy();
    await serverClosed;
    if (source.isInitialized) await source.destroy();
  }
}

async function readerSessions(lab: ReaderFaultLab): Promise<ReaderSession[]> {
  return lab.observer.query<ReaderSession[]>(
    `SELECT pid, query, xact_start IS NOT NULL AS "inTransaction"
     FROM pg_stat_activity WHERE datname=current_database() AND application_name=$1 ORDER BY pid`,
    [lab.applicationName],
  );
}

function withholdResponses(lab: ReaderFaultLab): readonly RelayConnection[] {
  const faulted = lab.connections.filter(({ peerClosed }) => !peerClosed);
  expect(faulted).toHaveLength(2);
  for (const connection of faulted) connection.withholding = true;
  return faulted;
}

async function expectWithheldQueries(
  lab: ReaderFaultLab,
  faulted: readonly RelayConnection[],
  queryPrefix: string,
): Promise<void> {
  await eventually(async () => {
    const sessions = await readerSessions(lab);
    return (
      faulted.every((connection) => connection.withheldBytes > 0 && !connection.peerClosed) &&
      sessions.length === 2 &&
      sessions.every((session) => session.query.startsWith(queryPrefix))
    );
  }, 'Both PostgreSQL queries reached the server and both responses were withheld');
}

async function expectRetirementAndReuse(
  lab: ReaderFaultLab,
  files: Readonly<Record<MediaFileKind, CommittedFile>>,
  faulted: readonly RelayConnection[],
  original: readonly ReaderSession[],
): Promise<void> {
  await eventually(async () => {
    const sessions = await readerSessions(lab);
    return (
      faulted.every((connection) => connection.peerClosed) &&
      original.every(({ pid }) => !sessions.some((session) => session.pid === pid))
    );
  }, 'The reader retired both stalled sockets while both responses remained withheld');

  const [video, pdf] = await openPair(lab, files);
  const fresh = await readerSessions(lab);
  expect(fresh.map((session) => session.inTransaction)).toEqual([true, true]);
  expect(fresh.every(({ pid }) => original.every((session) => session.pid !== pid))).toBe(true);
  await readPair(video, pdf);
  expect((await readerSessions(lab)).every((session) => !session.inTransaction)).toBe(true);
}

async function openPair(
  lab: ReaderFaultLab,
  files: Readonly<Record<MediaFileKind, CommittedFile>>,
): Promise<readonly [Readable, Readable]> {
  const [video, pdf] = await Promise.all([
    lab.open(files.VIDEO.descriptor),
    lab.open(files.PDF.descriptor, INTERVAL),
  ]);
  if (video.kind !== 'OPEN' || pdf.kind !== 'OPEN') {
    throw new Error(
      `Expected two concurrent genuine reads, received ${video.kind} and ${pdf.kind}.`,
    );
  }
  return [video.body, pdf.body];
}

async function readPair(video: Readable, pdf: Readable): Promise<void> {
  await Promise.all([
    expectBytes({ kind: 'OPEN', body: video }, VIDEO_FIXTURE.bytes),
    expectBytes(
      { kind: 'OPEN', body: pdf },
      MDI003_PDF_FIXTURE.bytes.subarray(INTERVAL.start, INTERVAL.end + 1),
    ),
  ]);
}

async function observeFailedRead(body: Readable) {
  const closed = new Promise<void>((resolve) => body.once('close', resolve));
  let received = 0;
  let failure: unknown;
  try {
    for await (const chunk of body) {
      if (Buffer.isBuffer(chunk)) received += chunk.length;
    }
  } catch (error) {
    failure = error;
  }
  await closed;
  return { received, failure, closed: body.closed };
}

async function eventually(condition: () => Promise<boolean>, message: string): Promise<void> {
  const deadline = performance.now() + 2_500;
  do {
    if (await condition()) return;
    await delay(25);
  } while (performance.now() < deadline);
  throw new Error(message);
}

async function within<T>(promise: Promise<T>, milliseconds: number, label: string): Promise<T> {
  const timer = new AbortController();
  const expired = delay(milliseconds, undefined, { signal: timer.signal }).then(() => {
    throw new Error(`${label} did not settle within ${milliseconds}ms.`);
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    timer.abort();
  }
}

async function finalizeFile(
  database: MediaTestDatabase,
  fixture: Mdi003FixtureFile,
): Promise<CommittedFile> {
  const draft = await makeMediaDraft(database, [fixture.kind]);
  const composer = new TypeOrmMediaFileFinalizationComposer(
    database.source,
    exactFixtureIngress(fixture),
  );
  const reserved = await database.source.transaction(async (manager) =>
    composer.reserveInAdmission(manager, await readAdmittedFixture(manager, database, draft), {
      idempotencyKey: randomUUID(),
      kind: fixture.kind,
      expectedPresentationVersion: 0,
      expectedSha256: fixture.sha256,
      expectedByteLength: fixture.byteLength,
      expiresAt: new Date(Date.now() + 600_000),
    }),
  );
  if (reserved.kind !== 'CREATED')
    throw new Error(`Expected a committed fixture reservation, received ${reserved.kind}.`);
  const { reference } = reserved;
  const enqueued = await composer.enqueueCommittedReservation(
    reserved,
    Readable.from([fixture.bytes]),
  );
  if (enqueued.kind !== 'ENQUEUED')
    throw new Error(`Expected fixture ingress to enqueue, received ${enqueued.kind}.`);
  await expect(composer.advance(enqueued.receipt)).resolves.toMatchObject({ kind: 'COMPLETED' });
  const write = await recoverStage(composer, reference.generationId, 'WRITE');
  await expect(composer.advance(write)).resolves.toMatchObject({ kind: 'COMPLETED' });
  const finalize = await recoverStage(composer, reference.generationId, 'FINALIZE');
  await expect(composer.advance(finalize)).resolves.toMatchObject({
    kind: 'COMPLETED',
    ready: { kind: 'RECORDED', reference },
  });

  const rows = await database.observer.query<ReadyAndWriteEvidence[]>(
    `SELECT g.ready_receipt_id AS "receiptId", r.object_identity AS "objectIdentity",
            r.sha256 AS "receiptDigest", r.byte_length AS "receiptLength",
            b.operation_key AS "writeOperationKey", b.bytes
     FROM ${database.schema}.media_immutable_content g
     JOIN ${database.schema}.media_finalize_receipts r ON r.id=g.ready_receipt_id AND r.generation_id=g.id
     JOIN ${database.schema}.media_file_effect_bytes b ON b.generation_id=g.id
     WHERE g.id=$1 AND g.content_kind=$2 AND g.state='READY'
       AND r.stage='FINALIZE' AND r.status='VERIFIED' AND r.consumed_at IS NOT NULL`,
    [reference.generationId, fixture.kind],
  );
  expect(rows).toHaveLength(1);
  const committed = rows[0];
  if (committed === undefined) throw new Error('Expected an independently visible READY fixture.');
  expect(committed).toMatchObject({
    receiptDigest: fixture.sha256,
    receiptLength: fixture.byteLength,
    writeOperationKey: write.operationKey,
    bytes: fixture.bytes,
  });
  expect(committed.receiptId).not.toBe(finalize.receiptId);
  return {
    descriptor: {
      contentKind: fixture.kind,
      generationId: reference.generationId,
      receiptId: committed.receiptId,
      objectIdentity: committed.objectIdentity,
      sha256: fixture.sha256,
      byteLength: fixture.byteLength,
    },
    writeOperationKey: committed.writeOperationKey,
  };
}

async function recoverStage(
  composer: TypeOrmMediaFileFinalizationComposer,
  generationId: string,
  stage: MediaFileEffectStage,
) {
  const recovered = await composer.recover({ generationId, stage });
  if (recovered.kind !== 'RECOVERED')
    throw new Error(`Expected ${stage} work, received ${recovered.kind}.`);
  return recovered.receipt;
}

/** The platform-dependent ingress is replaced with a bounded exact fixture. The real composer owns every persisted effect. */
function exactFixtureIngress(fixture: Mdi003FixtureFile): MediaSourceIngressPort {
  return {
    reserve: async (kind, byteLength) => {
      if (kind !== fixture.kind || byteLength !== fixture.byteLength) return null;
      let staged: Buffer | undefined;
      return {
        validate: async (body, expected, signal) => {
          const bytes = await collectBytes(body, fixture.byteLength);
          signal.throwIfAborted();
          if (
            expected.kind !== kind ||
            expected.byteLength !== byteLength ||
            expected.sha256 !== fixture.sha256 ||
            !bytes.equals(fixture.bytes)
          )
            return { kind: 'refused', reason: 'INVALID_INPUT' };
          staged = bytes;
          return { kind: 'ok', value: expected };
        },
        openReadStream: () => {
          if (staged === undefined) throw new Error('Expected an exact staged fixture.');
          return Readable.from([staged]);
        },
        release: async () => {
          staged = undefined;
        },
      };
    },
  };
}

async function collectBytes(body: Readable, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of body) {
    if (!Buffer.isBuffer(chunk) || length + chunk.length > limit)
      throw new Error('Invalid test body bytes.');
    chunks.push(chunk);
    length += chunk.length;
  }
  return Buffer.concat(chunks, length);
}

async function closeBody(body: Readable): Promise<void> {
  if (body.closed) return;
  const closed = once(body, 'close');
  body.destroy();
  await closed;
}

async function expectBytes(result: MediaProtectedFileOpenResult, expected: Buffer): Promise<void> {
  if (result.kind !== 'OPEN') throw new Error(`Expected an open reader, received ${result.kind}.`);
  try {
    const [bytes] = await Promise.all([
      collectBytes(result.body, expected.length),
      once(result.body, 'close'),
    ]);
    expect(bytes).toEqual(expected);
  } finally {
    await closeBody(result.body);
  }
}

type ClosedOutcome = 'UNAVAILABLE' | 'OBJECT_ABSENT';

async function expectNoBody(
  result: MediaProtectedFileOpenResult,
  expected: ClosedOutcome,
): Promise<void> {
  if (result.kind === 'OPEN') await closeBody(result.body);
  expect(result).toEqual({ kind: expected });
}

async function readerTransactions(database: MediaTestDatabase): Promise<number> {
  const [row] = await database.observer.query<{ count: number }[]>(
    `SELECT count(*)::integer AS count FROM pg_stat_activity
     WHERE datname=current_database() AND application_name=$1 AND xact_start IS NOT NULL`,
    [READER_SESSION],
  );
  if (row === undefined) throw new Error('Expected a reader transaction count.');
  return row.count;
}

async function replaceLastByte(
  database: MediaTestDatabase,
  descriptor: MediaProtectedFileDescriptor,
): Promise<void> {
  expect(descriptor.byteLength - 1).toBeGreaterThan(INTERVAL.end);
  const result = await database.observer.transaction(async (manager) => {
    await manager.query("SET LOCAL lock_timeout = '2s'");
    return manager.query<{ sha256: string; byte_length: number; actual_sha256: string }[]>(
      `UPDATE ${database.schema}.media_file_effect_bytes
       SET bytes=set_byte(bytes, byte_length-1, (get_byte(bytes, byte_length-1)+1)%256)
       WHERE generation_id=$1
       RETURNING sha256, byte_length, encode(sha256(bytes), 'hex') AS actual_sha256`,
      [descriptor.generationId],
    );
  });
  expect(result).toEqual([
    [
      {
        sha256: descriptor.sha256,
        byte_length: descriptor.byteLength,
        actual_sha256: expect.not.stringMatching(descriptor.sha256),
      },
    ],
    1,
  ]);
}

async function restoreBytes(
  database: MediaTestDatabase,
  descriptor: MediaProtectedFileDescriptor,
  bytes: Buffer,
): Promise<void> {
  await database.observer.query(
    `UPDATE ${database.schema}.media_file_effect_bytes SET bytes=$2 WHERE generation_id=$1`,
    [descriptor.generationId, bytes],
  );
}

function syntheticVideoFixture(): Mdi003FixtureFile {
  // One silent 32×32 H.264 blue frame, generated with FFmpeg and validated with ffprobe.
  const bytes = Buffer.from(
    'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAALpbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAA+gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAjh0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAACAAAAAgAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAPoAAAAAAABAAAAAAGwbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAABAAAAAQABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABW21pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAARtzdGJsAAAAt3N0c2QAAAAAAAAAAQAAAKdhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAACAAIABIAAAASAAAAAAAAAABDExhdmMgbGlieDI2NAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAALWF2Y0MBQsAK/+EAFmdCwAraJbARAAADAAEAAAMAAg8SJqABAARozg/IAAAAEHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAAAE4AAAAAAAAAAGHN0dHMAAAAAAAAAAQAAAAEAAEAAAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAABAAAAAQAAABRzdHN6AAAAAAAAAnAAAAABAAAAFHN0Y28AAAAAAAAAAQAAAxkAAAA9dWR0YQAAADVtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAAAhpbHN0AAAACGZyZWUAAAJ4bWRhdAAAAlMGBf//T9xF6b3m2Ui3lizYINkj7u94MjY0IC0gY29yZSAxNjUgcjMyMjMgMDQ4MGNiMCAtIEguMjY0L01QRUctNCBBVkMgY29kZWMgLSBDb3B5bGVmdCAyMDAzLTIwMjUgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0wIHJlZj0xIGRlYmxvY2s9MDowOjAgYW5hbHlzZT0wOjAgbWU9ZGlhIHN1Ym1lPTAgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MCBtZV9yYW5nZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTAgOHg4ZGN0PTAgY3FtPTAgZGVhZHpvbmU9MjEsMTEgZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9MCB0aHJlYWRzPTEgbG9va2FoZWFkX3RocmVhZHM9MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxhY2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz0wIHdlaWdodHA9MCBrZXlpbnQ9MjUwIGtleWludF9taW49MSBzY2VuZWN1dD0wIGludHJhX3JlZnJlc2g9MCByYz1jcmYgbWJ0cmVlPTAgY3JmPTIzLjAgcWNvbXA9MC42MCBxcG1pbj0wIHFwbWF4PTY5IHFwc3RlcD00IGlwX3JhdGlvPTEuNDAgYXE9MACAAAAAFWWIhDoRigACMXHAAEPKOAAIBcnXXg==',
    'base64',
  );
  const sha256 = '08d0a933f56429c5f15f4df50aab95efc5e9a0451ee8d8622a4b71630d08d167';
  if (createHash('sha256').update(bytes).digest('hex') !== sha256)
    throw new Error('Synthetic VIDEO fixture digest changed unexpectedly.');
  return { kind: 'VIDEO', bytes, byteLength: bytes.length, sha256 };
}
