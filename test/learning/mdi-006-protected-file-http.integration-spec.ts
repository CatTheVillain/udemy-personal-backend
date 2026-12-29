import { createHash, randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import type { DestinationStream } from 'pino';
import request, { type Response } from 'supertest';
import { DataSource } from 'typeorm';

import { TypeOrmCatalogMediaBindingFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-media-binding.factory';
import { TypeOrmMediaProtectedFileReader } from '../../src/modules/media/infrastructure/persistence/typeorm-media-protected-file-reader';
import { FRAGMENTED_VIDEO, ORDINARY_VIDEO } from '../fixtures/catalog-media-mp4.fixture';
import { MDI003_PDF_FIXTURE, type Mdi003FixtureFile } from '../media/mdi-003.fixture';
import {
  authenticateLearningActor,
  awaitTestLatch,
  LEARNING_ORIGIN,
  restrictLearningCourse,
  startLearningDatabase,
  testLatch,
  withIdentity,
  type LearningActor,
  type LearningDatabase,
} from './learning.fixture';
import {
  mdi006ContentPath,
  mountMdi006Application,
  replaceMdi006Pointer,
  seedMdi006ProtectedFile,
  seedMdi006TextOrLegacy,
  type Mdi006ProtectedFile,
} from './mdi-006-file-delivery.fixture';

const DOC_PATH = '/api/v1/learning/enrollments/{enrollmentTarget}/lessons/{stableLessonId}/content';
const VIDEO_FIXTURE: Mdi003FixtureFile = {
  kind: 'VIDEO',
  bytes: ORDINARY_VIDEO,
  byteLength: ORDINARY_VIDEO.length,
  sha256: createHash('sha256').update(ORDINARY_VIDEO).digest('hex'),
};
const FILE_FIXTURES = [VIDEO_FIXTURE, MDI003_PDF_FIXTURE];
const BAD_ORIGIN = 'https://unauthorized-origin.example.test';
const NO_FILE_METADATA = ['accept-ranges', 'content-range', 'content-disposition', 'location'];
const READER_APPLICATION = 'mdi006-http-reader';

interface LiveReaderTransaction {
  readonly pid: number;
  readonly transactionStartedAt: string;
  readonly backendStartedAt: string;
  readonly state: string;
}

class CaptureLogs implements DestinationStream {
  public records: string[] = [];

  public write(message: string): void {
    this.records.push(message);
  }
}

describe('MDI-006 real PostgreSQL protected lesson content HTTP', () => {
  let database: LearningDatabase;
  let app: INestApplication;
  let source: DataSource;
  let reader: TypeOrmMediaProtectedFileReader;
  let learner: LearningActor;
  let outsider: LearningActor;
  let files: ReadonlyMap<string, Mdi006ProtectedFile>;
  const logs = new CaptureLogs();

  beforeAll(async () => {
    database = await startLearningDatabase();
    const options = database.source.options;
    if (options.type !== 'postgres')
      throw new Error('Expected the isolated PostgreSQL reader source.');
    source = new DataSource({
      ...options,
      connectTimeoutMS: 2000,
      applicationName: READER_APPLICATION,
    });
    await source.initialize();
    reader = new TypeOrmMediaProtectedFileReader(source);
    app = await mountMdi006Application(database, () => reader, logs);
    await app.listen(0, '127.0.0.1');
    learner = await authenticateLearningActor(app, database.source);
    outsider = await authenticateLearningActor(app, database.source);
    const video = await seedMdi006ProtectedFile(database, learner.id, VIDEO_FIXTURE);
    const pdf = await seedMdi006ProtectedFile(database, learner.id, MDI003_PDF_FIXTURE);
    files = new Map([
      [VIDEO_FIXTURE.kind, video],
      [MDI003_PDF_FIXTURE.kind, pdf],
    ]);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      try {
        if (source?.isInitialized) await source.destroy();
      } finally {
        await database?.close();
      }
    }
  });

  function fileNamed(kind: string): Mdi006ProtectedFile {
    const fixture = files.get(kind);
    if (fixture === undefined) throw new Error(`Missing authenticated ${kind} fixture.`);
    return fixture;
  }

  it.each(FILE_FIXTURES)(
    'AC-01/02/03/06 serves exact $kind, reattesting for each range',
    async (fixture) => {
      const file = fileNamed(fixture.kind);
      const inspect = jest.spyOn(reader, 'inspect');
      const open = jest.spyOn(reader, 'open');
      const type = fixture.kind === 'PDF' ? 'application/pdf' : 'video/mp4';
      const full = await withIdentity(request(app.getHttpServer()).get(file.path), learner).expect(
        200,
      );
      expectFile(full, type, fixture.bytes);
      expect(full.headers['content-range']).toBeUndefined();
      const last = fixture.byteLength - 1;
      const cases = [
        { range: 'bytes=1-7', start: 1, end: 7 },
        { range: `bytes=${last - 7}-`, start: last - 7, end: last },
        { range: 'bytes=-8', start: last - 7, end: last },
        { range: `bytes=${last - 2}-${last + 10}`, start: last - 2, end: last },
      ];
      for (const { range, start, end } of cases) {
        const response = await withIdentity(request(app.getHttpServer()).get(file.path), learner)
          .set('Range', range)
          .expect(206);
        expectFile(response, type, fixture.bytes.subarray(start, end + 1));
        expect(response.headers['content-range']).toBe(
          `bytes ${start}-${end}/${fixture.byteLength}`,
        );
        expect(open).toHaveBeenLastCalledWith(expect.objectContaining(file.descriptor), {
          start,
          end,
        });
      }
      expect(inspect.mock.calls).toEqual(
        Array.from({ length: 1 + cases.length }, () => [expect.objectContaining(file.descriptor)]),
      );
      expect(open).toHaveBeenNthCalledWith(1, expect.objectContaining(file.descriptor), undefined);
    },
  );

  it('AC-01/03/05 denies invalid sessions, other learners, unknown lessons and selectors before the reader', async () => {
    const file = fileNamed('VIDEO');
    const inspect = jest.spyOn(reader, 'inspect');
    const open = jest.spyOn(reader, 'open');
    const client = request(app.getHttpServer());
    const noSession = await client.get(file.path).set('Range', 'bytes=not-a-range').expect(401);
    expectPrivateProblem(noSession, 'AUTHENTICATION_REQUIRED');
    const badSession = await client
      .get(file.path)
      .set('Cookie', '__Host-session=invalid-session-sentinel')
      .expect(401);
    expectPrivateProblem(badSession, 'AUTHENTICATION_REQUIRED');
    const wrongOwner = await withIdentity(client.get(file.path), outsider)
      .set('Range', 'bytes=0-7')
      .expect(404);
    expectPrivateProblem(wrongOwner, 'LEARNING_TARGET_NOT_FOUND');
    const nonmember = await withIdentity(
      client.get(mdi006ContentPath(file.enrollmentTarget, randomUUID())),
      learner,
    ).expect(404);
    expectPrivateProblem(nonmember, 'LESSON_NOT_AVAILABLE');
    const invalidPath = await withIdentity(
      client.get(mdi006ContentPath(file.enrollmentTarget, 'invalid-id')),
      learner,
    ).expect(400);
    expectPrivateProblem(invalidPath, 'REQUEST_INVALID');
    const invalidQuery = await withIdentity(
      client.get(file.path).query({ contentRef: file.reference.contentRef }),
      learner,
    ).expect(400);
    expectPrivateProblem(invalidQuery, 'REQUEST_INVALID');
    const invalidBody = await withIdentity(
      client.get(file.path).send({ kind: 'PDF' }),
      learner,
    ).expect(400);
    expectPrivateProblem(invalidBody, 'REQUEST_INVALID');
    expect(inspect).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it.each(['bytes=head', 'bytes=1-2,4-5', 'bytes=100000-'])(
    'AC-03 returns 416 after qualifying real bytes for %s',
    async (range) => {
      const file = fileNamed('VIDEO');
      const inspect = jest.spyOn(reader, 'inspect');
      const open = jest.spyOn(reader, 'open');
      const response = await withIdentity(request(app.getHttpServer()).get(file.path), learner)
        .set('Range', range)
        .expect(416);
      expectPrivateProblem(response, 'LESSON_RANGE_NOT_SATISFIABLE');
      expect(inspect).toHaveBeenCalledWith(expect.objectContaining(file.descriptor));
      expect(open).not.toHaveBeenCalled();
    },
  );

  it('AC-03/05 keeps the untouched default closed for the same enrolled and durable content', async () => {
    const file = fileNamed('VIDEO');
    const defaultApp = await mountMdi006Application(database, undefined, logs);
    try {
      await defaultApp.listen(0, '127.0.0.1');
      const client = request(defaultApp.getHttpServer());
      const full = await withIdentity(client.get(file.path), learner).expect(503);
      expectPrivateProblem(full, 'LESSON_DELIVERY_UNAVAILABLE');
      const ranged = await withIdentity(client.get(file.path), learner)
        .set('Range', 'bytes=not-a-range')
        .expect(503);
      expectPrivateProblem(ranged, 'LESSON_RANGE_UNAVAILABLE');
    } finally {
      await defaultApp.close();
    }
  });

  it('AC-01/04 freshly denies the prior whole and range entitlement following revoke or restriction', async () => {
    const revocable = await seedMdi006ProtectedFile(database, learner.id, MDI003_PDF_FIXTURE);
    const restricted = await seedMdi006ProtectedFile(database, learner.id, MDI003_PDF_FIXTURE);
    const client = request(app.getHttpServer());
    const allowed = await withIdentity(client.get(revocable.path), learner).expect(200);
    expectFile(allowed, 'application/pdf', MDI003_PDF_FIXTURE.bytes);
    const allowedRange = await withIdentity(client.get(restricted.path), learner)
      .set('Range', 'bytes=1-7')
      .expect(206);
    expectFile(allowedRange, 'application/pdf', MDI003_PDF_FIXTURE.bytes.subarray(1, 8));
    await database.source.query(
      `UPDATE ${database.schema}.learning_enrollments
       SET status = 'REVOKED', revoked_at = clock_timestamp(),
           revocation_source_order_id = captured_order_id, revocation_source_event_id = $2
       WHERE enrollment_id = $1`,
      [revocable.enrollmentTarget, randomUUID()],
    );
    await database.source.transaction((manager) =>
      restrictLearningCourse(manager, restricted.course, [restricted.lessonId]),
    );

    const inspect = jest.spyOn(reader, 'inspect');
    const open = jest.spyOn(reader, 'open');
    for (const [file, status, code] of [
      [revocable, 404, 'LEARNING_TARGET_NOT_FOUND'],
      [restricted, 403, 'LEARNING_ACCESS_DENIED'],
    ] as const) {
      expectPrivateProblem(await withIdentity(client.get(file.path), learner).expect(status), code);
      expectPrivateProblem(
        await withIdentity(client.get(file.path), learner).set('Range', 'bytes=1-7').expect(status),
        code,
      );
    }
    expect(inspect).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it('AC-01 keeps acquired bytes after Media pointer replacement and switches only on exact selected MINOR agreement', async () => {
    const original = fileNamed('VIDEO');
    const replacement = await replaceMdi006Pointer(database, original, {
      kind: 'VIDEO',
      bytes: FRAGMENTED_VIDEO,
      byteLength: FRAGMENTED_VIDEO.length,
      sha256: createHash('sha256').update(FRAGMENTED_VIDEO).digest('hex'),
    });
    expect(replacement.descriptor.sha256).not.toBe(original.descriptor.sha256);
    const inspect = jest.spyOn(reader, 'inspect');
    const get = () => withIdentity(request(app.getHttpServer()).get(original.path), learner);
    const acquired = await get().expect(200);
    expectFile(acquired, 'video/mp4', ORDINARY_VIDEO);
    expect(inspect).toHaveBeenLastCalledWith(expect.objectContaining(original.descriptor));

    await replacement.selectMinor();
    const selected = await get().set('Range', 'bytes=0-127').expect(206);
    expectFile(selected, 'video/mp4', FRAGMENTED_VIDEO.subarray(0, 128));
    expect(inspect).toHaveBeenLastCalledWith(expect.objectContaining(replacement.descriptor));

    // Exercise the explicit agreement branch after the real Catalog read succeeds.
    // This transient fault is distinct from the authentic, database-backed positive above.
    const exportRead = TypeOrmCatalogMediaBindingFactory.createAttestedReadExport.bind(
      TypeOrmCatalogMediaBindingFactory,
    );
    let divergent = false;
    jest
      .spyOn(TypeOrmCatalogMediaBindingFactory, 'createAttestedReadExport')
      .mockImplementation(async (input) => {
        const actual = await exportRead(input);
        return {
          readPort: {
            resolveAttestedExact: async (key) => {
              const attested = await actual.readPort.resolveAttestedExact(key);
              if (attested.kind !== 'FOUND') return attested;
              expect(attested.contentRef).toBe(replacement.reference.contentRef);
              divergent = true;
              return { ...attested, contentRef: original.reference.contentRef };
            },
          },
        };
      });
    inspect.mockClear();
    const open = jest.spyOn(reader, 'open');
    const disagreement = await get().set('Range', 'bytes=0-127').expect(503);
    expectPrivateProblem(disagreement, 'LESSON_DELIVERY_UNAVAILABLE');
    expect(divergent).toBe(true);
    expect(inspect).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it('AC-01/04 keeps admission frozen for an in-flight read that commits before enrollment revoke', async () => {
    const valid = await seedMdi006ProtectedFile(database, learner.id, MDI003_PDF_FIXTURE);
    const admissionCommitted = testLatch();
    const inspectReal = reader.inspect.bind(reader);
    const inspect = jest.spyOn(reader, 'inspect').mockImplementationOnce(async (descriptor) => {
      await admissionCommitted.pause();
      return inspectReal(descriptor);
    });
    const client = request(app.getHttpServer());
    const first = withIdentity(client.get(valid.path), learner).then((res) => res);
    try {
      await awaitTestLatch(admissionCommitted, first);
      const revoked = await database.source.transaction((manager) =>
        manager.query(
          `UPDATE ${database.schema}.learning_enrollments
         SET status = 'REVOKED', revoked_at = clock_timestamp(),
             revocation_source_order_id = captured_order_id, revocation_source_event_id = $2
         WHERE enrollment_id = $1 RETURNING enrollment_id`,
          [valid.enrollmentTarget, randomUUID()],
        ),
      );
      expect(revoked).toEqual([[{ enrollment_id: valid.enrollmentTarget }], 1]);
      const impossibleReopen = await withIdentity(client.get(valid.path), learner)
        .set('Range', 'bytes=0-7')
        .expect(404);
      expectPrivateProblem(impossibleReopen, 'LEARNING_TARGET_NOT_FOUND');
      expect(inspect).toHaveBeenCalledTimes(1);
    } finally {
      admissionCommitted.release();
      await first;
    }
    const admitted = await first;
    expect(admitted.status).toBe(200);
    expectFile(admitted, 'application/pdf', MDI003_PDF_FIXTURE.bytes);
  });

  it('AC-04 returns a private 503 on a failed first PostgreSQL slice and releases both reader slots for reuse', async () => {
    const file = fileNamed('PDF');
    const client = request(app.getHttpServer());
    const openReal = reader.open.bind(reader);
    const errors: Error[] = [];
    let bodyClosed = false;
    let terminatedBackend: number | undefined;
    const open = jest.spyOn(reader, 'open').mockImplementationOnce(async (descriptor, interval) => {
      const opened = await openReal(descriptor, interval);
      if (opened.kind !== 'OPEN')
        throw new Error(`Expected the real reader to open, got ${opened.kind}.`);
      const body = opened.body;
      body.once('error', (error: Error) => errors.push(error));
      body.once('close', () => {
        bodyClosed = true;
      });
      try {
        expect(body).toMatchObject({ destroyed: false, readableLength: 0, readableFlowing: null });
        terminatedBackend = await terminateOwnedReader(database, source);
        expect(body.destroyed).toBe(false);
        return opened;
      } catch (error: unknown) {
        body.destroy();
        throw error;
      }
    });
    const failure = await withIdentity(client.get(file.path), learner)
      .timeout({ response: 10_000, deadline: 15_000 })
      .expect(503);
    expectPrivateProblem(failure, 'LESSON_DELIVERY_UNAVAILABLE');
    expect(failure.body).toMatchObject({ detail: 'The request could not be completed.' });
    expect(failure.headers['content-length']).toBe(String(Buffer.byteLength(failure.text)));
    expect(failure.text).not.toContain(file.descriptor.objectIdentity);
    expect(failure.text).not.toContain(file.descriptor.sha256);
    expect(terminatedBackend).toEqual(expect.any(Number));
    expect(errors.map((error) => error.message)).toEqual(['Media byte slice unavailable.']);
    expect(bodyClosed).toBe(true);
    expect(await liveReaderTransactions(database)).toEqual([]);
    const remaining = await database.source.query<readonly { readonly pid: number }[]>(
      'SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND pid = $1',
      [terminatedBackend],
    );
    expect(remaining).toEqual([]);

    const firstSlot = testLatch();
    const secondSlot = testLatch();
    const closed: Promise<void>[] = [];
    for (const slot of [firstSlot, secondSlot]) {
      open.mockImplementationOnce(async (descriptor, interval) => {
        const opened = await openReal(descriptor, interval);
        if (opened.kind === 'OPEN') {
          closed.push(new Promise((resolve) => opened.body.once('close', resolve)));
          await slot.pause();
        }
        return opened;
      });
    }
    const first = withIdentity(client.get(file.path), learner)
      .set('Range', 'bytes=0-7')
      .then((res) => res);
    let second: Promise<Response> | undefined;
    try {
      await awaitTestLatch(firstSlot, first);
      second = withIdentity(client.get(file.path), learner)
        .set('Range', 'bytes=8-15')
        .then((res) => res);
      await awaitTestLatch(secondSlot, second);
      const active = await liveReaderTransactions(database);
      expect(active).toHaveLength(2);
      expect(
        active.every(
          ({ pid, state }) => pid !== terminatedBackend && state === 'idle in transaction',
        ),
      ).toBe(true);
    } finally {
      firstSlot.release();
      secondSlot.release();
      await Promise.allSettled([first, second]);
    }
    for (const [response, start] of [
      [await first, 0],
      [await second, 8],
    ] as const) {
      expect(response?.status).toBe(206);
      if (response === undefined) throw new Error('Expected the two replacement range reads.');
      const end = start + 7;
      expect(response.headers['content-range']).toBe(
        `bytes ${start}-${end}/${MDI003_PDF_FIXTURE.byteLength}`,
      );
      expectFile(response, 'application/pdf', MDI003_PDF_FIXTURE.bytes.subarray(start, end + 1));
    }
    expect(closed).toHaveLength(2);
    await Promise.all(closed);
    expect(await liveReaderTransactions(database)).toEqual([]);
  });

  it('AC-02/05 distinguishes corrupt and absent objects after admission and redacts real logs', async () => {
    const valid = await seedMdi006ProtectedFile(database, learner.id, MDI003_PDF_FIXTURE);
    const client = request(app.getHttpServer());
    expectFile(
      await withIdentity(client.get(valid.path), learner).expect(200),
      'application/pdf',
      MDI003_PDF_FIXTURE.bytes,
    );
    const changed = await database.source.query(
      `UPDATE ${database.schema}.media_file_effect_bytes SET bytes = set_byte(bytes, 0, 7)
       WHERE generation_id = $1 RETURNING generation_id`,
      [valid.descriptor.generationId],
    );
    expect(changed).toEqual([[{ generation_id: valid.descriptor.generationId }], 1]);
    const requestId = randomUUID();
    const marker = 'synthetic-private-mdi006-error';
    const corrupt = await withIdentity(client.get(valid.path), learner)
      .set('X-Request-Id', requestId)
      .set('Authorization', `Bearer ${marker}`)
      .expect(503);
    expectPrivateProblem(corrupt, 'LESSON_DELIVERY_UNAVAILABLE');
    expect(corrupt.headers['x-request-id']).toBe(requestId);
    expect(corrupt.body).toHaveProperty('requestId', requestId);
    const deleted = await database.source.query(
      `DELETE FROM ${database.schema}.media_file_effect_bytes WHERE generation_id = $1 RETURNING generation_id`,
      [valid.descriptor.generationId],
    );
    expect(deleted).toEqual([[{ generation_id: valid.descriptor.generationId }], 1]);
    const absent = await withIdentity(client.get(valid.path), learner)
      .set('Range', 'bytes=0-7')
      .expect(404);
    expectPrivateProblem(absent, 'LESSON_CONTENT_NOT_AVAILABLE');
    const safeLog = logs.records.find((entry) => entry.includes(requestId));
    expect(safeLog).toBeDefined();
    expect(JSON.parse(safeLog ?? '')).toMatchObject({
      req: { method: 'GET', id: requestId },
      res: { statusCode: 503 },
    });
    const observable = JSON.stringify([
      corrupt.headers,
      corrupt.body,
      absent.headers,
      absent.body,
      safeLog,
    ]);
    for (const privateValue of [
      marker,
      learner.cookie,
      valid.descriptor.generationId,
      valid.descriptor.receiptId,
      valid.descriptor.objectIdentity,
      valid.descriptor.sha256,
      valid.reference.contentRef,
      valid.writeOperationKey,
    ]) {
      expect(observable).not.toContain(privateValue);
    }
  });

  it('AC-05 documents binary length and conditional range headers in generated OpenAPI', async () => {
    const document = await request(app.getHttpServer()).get('/api/v1/docs-json').expect(200);
    const paths = record(record(document.body).paths);
    const operation = record(record(paths[DOC_PATH]).get);
    const responses = record(operation.responses);
    const whole = record(record(responses['200']).headers);
    const partial = record(record(responses['206']).headers);
    expect(whole['Content-Length']).toMatchObject({
      schema: { type: 'integer' },
      description: expect.stringMatching(/file|binary/i),
    });
    expect(whole['Accept-Ranges']).toMatchObject({
      description: expect.stringMatching(/capabilit|support/i),
    });
    expect(whole['Content-Range']).toBeUndefined();
    expect(partial['Content-Length']).toMatchObject({ schema: { type: 'integer' } });
    expect(partial['Content-Range']).toMatchObject({ schema: { type: 'string' } });
    for (const code of ['400', '401', '403', '404', '416', '500', '503']) {
      expect(record(record(responses[code]).content)['application/problem+json']).toBeDefined();
    }
    expect(operation.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'enrollmentTarget',
          in: 'path',
          required: true,
          schema: { type: 'string', format: 'uuid' },
        }),
        expect.objectContaining({
          name: 'stableLessonId',
          in: 'path',
          required: true,
          schema: { type: 'string', format: 'uuid' },
        }),
        expect.objectContaining({ name: 'Range', in: 'header', required: false }),
      ]),
    );
    expect(operation.security).toEqual(expect.arrayContaining([{ preAuthSession: [] }]));
    expect(
      record(record(record(document.body).components).securitySchemes).preAuthSession,
    ).toMatchObject({ type: 'apiKey', name: '__Host-session', in: 'cookie' });
    for (const code of ['200', '206']) {
      const content = record(record(responses[code]).content);
      for (const type of ['video/mp4', 'application/pdf']) {
        expect(content[type]).toEqual({ schema: { type: 'string', format: 'binary' } });
      }
    }
  });

  it('AC-05 keeps credentialed range CORS on the configured allowlist only', async () => {
    const client = request(app.getHttpServer());
    const file = fileNamed('PDF');
    const allowed = await withIdentity(client.get(file.path), learner)
      .set('Range', 'bytes=0-7')
      .expect(206);
    expect(allowed.headers['access-control-allow-origin']).toBe(LEARNING_ORIGIN);
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');
    expect(allowed.headers['access-control-expose-headers']).toBe('Retry-After');
    const preflight = await client
      .options(file.path)
      .set('Origin', LEARNING_ORIGIN)
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'range')
      .expect(204);
    expect(preflight.headers['access-control-allow-headers']).toBe('range');
    const denied = await client
      .get(file.path)
      .set('Cookie', learner.cookie)
      .set('Origin', BAD_ORIGIN)
      .expect(200);
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
    expect(denied.headers['access-control-allow-credentials']).toBeUndefined();
    expect(denied.headers['access-control-expose-headers']).toBeUndefined();
  });

  it('AC-05 matches generated TEXT envelope and keeps legacy FILE closed after a real seal', async () => {
    const inspect = jest.spyOn(reader, 'inspect');
    const open = jest.spyOn(reader, 'open');
    const client = request(app.getHttpServer());
    const usesText = [
      ['LEGACY_TEXT', 'Lesson'],
      ['IMMUTABLE_TEXT', 'Immutable protected TEXT.'],
    ] as const;
    for (const [kind, value] of usesText) {
      const path = await seedMdi006TextOrLegacy(database, learner.id, kind);
      const text = await withIdentity(client.get(path), learner).expect(200);
      expect(text.type).toBe('application/json');
      expect(text.headers['cache-control']).toBe('private, no-store');
      expect(text.body).toEqual({
        data: {
          contentKind: 'TEXT',
          document: { blocks: [{ kind: 'paragraph', children: [{ kind: 'text', value }] }] },
        },
      });
    }
    const legacyFile = await seedMdi006TextOrLegacy(database, learner.id, 'LEGACY_FILE');
    expectPrivateProblem(
      await withIdentity(client.get(legacyFile), learner).expect(503),
      'LESSON_DELIVERY_UNAVAILABLE',
    );
    expect(inspect).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();

    const docs = record((await client.get('/api/v1/docs-json').expect(200)).body);
    const schemas = record(record(docs.components).schemas);
    const pathItem = record(record(docs.paths)[DOC_PATH]);
    const response = record(record(record(pathItem.get).responses)['200']);
    const json = record(record(response.content)['application/json']);
    const envelope = resolveLocalSchema(schemas, json.schema);
    expect(envelope.required).toEqual(['data']);
    expect(Object.keys(record(envelope.properties))).toEqual(['data']);
    const payload = resolveLocalSchema(schemas, record(envelope.properties).data);
    expect(payload.required).toEqual(expect.arrayContaining(['contentKind', 'document']));
    expect(Object.keys(record(payload.properties)).sort()).toEqual(['contentKind', 'document']);
    expect(record(payload.properties).contentKind).toMatchObject({ enum: ['TEXT'] });
  });
});

function liveReaderTransactions(
  database: LearningDatabase,
): Promise<readonly LiveReaderTransaction[]> {
  return database.source.query(
    `SELECT pid, xact_start::text AS "transactionStartedAt", backend_start::text AS "backendStartedAt", state
       FROM pg_stat_activity
      WHERE datname = current_database() AND usename = current_user AND application_name = $1
        AND backend_type = 'client backend' AND pid <> pg_backend_pid() AND xact_start IS NOT NULL`,
    [READER_APPLICATION],
  );
}

async function terminateOwnedReader(
  database: LearningDatabase,
  readerSource: DataSource,
): Promise<number> {
  const observer = database.source.options;
  const reader = readerSource.options;
  if (
    observer.type !== 'postgres' ||
    reader.type !== 'postgres' ||
    observer.host !== '127.0.0.1' ||
    reader.host !== observer.host ||
    reader.port !== observer.port ||
    reader.database !== observer.database ||
    reader.username !== observer.username ||
    reader.applicationName !== READER_APPLICATION ||
    typeof observer.database !== 'string' ||
    !/^identityit[a-f0-9]{24}_db$/u.test(observer.database) ||
    database.schema !== `"${observer.database.replace(/_db$/u, '_schema')}"`
  )
    throw new Error('Expected the dedicated reader pool and exact disposable database.');

  const active = await liveReaderTransactions(database);
  expect(active).toHaveLength(1);
  const target = active[0];
  if (target?.state !== 'idle in transaction')
    throw new Error('Expected exactly one open idle reader transaction.');
  // The real reader opens its verified snapshot READ ONLY. Before signaling, verify that
  // the same backend and transaction still hold the byte table's read lock.
  const result = await database.source.query<readonly { readonly terminated: boolean }[]>(
    `SELECT pg_terminate_backend(a.pid, 2000) AS terminated FROM pg_stat_activity a
      WHERE a.pid = $1 AND a.datname = current_database() AND a.usename = current_user
        AND a.application_name = $2 AND a.backend_type = 'client backend' AND a.pid <> pg_backend_pid()
        AND a.xact_start::text = $3 AND a.backend_start::text = $4 AND a.state = 'idle in transaction'
        AND EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid = a.pid
                     AND l.relation = to_regclass($5) AND l.mode = 'AccessShareLock' AND l.granted)`,
    [
      target.pid,
      READER_APPLICATION,
      target.transactionStartedAt,
      target.backendStartedAt,
      `${database.schema}.media_file_effect_bytes`,
    ],
  );
  expect(result).toEqual([{ terminated: true }]);
  return target.pid;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Expected an object in generated OpenAPI.');
  return Object.fromEntries(Object.entries(value));
}

function resolveLocalSchema(
  schemas: Record<string, unknown>,
  reference: unknown,
): Record<string, unknown> {
  const ref = record(reference).$ref;
  const prefix = '#/components/schemas/';
  if (typeof ref !== 'string' || !ref.startsWith(prefix))
    throw new Error('Expected a generated component reference.');
  return record(schemas[ref.slice(prefix.length)]);
}

function expectPrivateProblem(response: Response, code: string): void {
  expect(response.type).toBe('application/problem+json');
  expect(response.body).toMatchObject({ code, status: response.status });
  expect(response.headers['cache-control']).toBe('private, no-store');
  // Express may frame or tag the Problem Details JSON independently of the protected file.
  for (const header of NO_FILE_METADATA) expect(response.headers[header]).toBeUndefined();
  const etag: unknown = response.headers.etag;
  if (etag !== undefined) expect(etag).toMatch(/^W\/"[\da-f]+-[\w+/]+"$/iu);
}

function expectFile(response: Response, type: string, expected: Buffer): void {
  expect(response.type).toBe(type);
  expect(response.body).toEqual(expected);
  expect(response.headers['content-length']).toBe(String(expected.length));
  expect(response.headers['content-disposition']).toBe('attachment');
  expect(response.headers['cache-control']).toBe('private, no-store');
  expect(response.headers['accept-ranges']).toBe('bytes');
  expect(response.headers.location).toBeUndefined();
  expect(response.headers.etag).toBeUndefined();
}
