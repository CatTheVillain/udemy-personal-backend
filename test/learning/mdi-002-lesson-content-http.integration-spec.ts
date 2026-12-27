import { randomBytes, randomUUID } from 'node:crypto';
import {
  request as createHttpRequest,
  type ClientRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';

import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test as NestTest } from '@nestjs/testing';
import type { DataSource, QueryRunner } from 'typeorm';
import request, { type Response } from 'supertest';

import { AppModule } from '../../src/app.module';
import { configureApplication } from '../../src/main';
import {
  LEARNING_PROTECTED_LESSON_DELIVERY_PORT,
  type LearningProtectedLessonDeliveryResult,
  type ProtectedLessonDeliveryInput,
} from '../../src/modules/learning/application/interfaces/learning-protected-lesson-delivery.port';
import {
  MEDIA_PROTECTED_FILE_READER_PORT,
  type MediaProtectedFileDescriptor,
  type MediaProtectedFileReaderPort,
} from '../../src/modules/media/application/interfaces/media-protected-file-reader.port';
import type { SanitizedMarkdown } from '../../src/modules/media/domain/media-markdown';
import type { LearningContentKind } from '../../src/modules/learning/domain/learning.types';
import {
  authenticateLearningActor,
  awaitTestLatch,
  captureFor,
  expectDatabaseBlock,
  LEARNING_ORIGIN,
  publishInitialFixture,
  restrictLearningCourse,
  startLearningDatabase,
  testLatch,
  withIdentity,
  type LearningDatabase,
  type TestLatch,
} from './learning.fixture';
import { LearningCapturedAcquisitionScopeFactory } from '../../src/modules/learning/infrastructure/persistence/learning-captured-acquisition-scope.factory';
import { TypeOrmCatalogMediaBindingFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-media-binding.factory';
import { insertMediaAssociation, newBindingLesson } from '../catalog/catalog-media-binding.fixture';
import {
  backendPid,
  startWriterTransaction,
  type WriterTicket,
} from '../fixtures/catalog-publication-lock.fixture';
import {
  seedProtectedRaceFile,
  type ProtectedRaceFileFixture,
} from './mdi-002-lesson-content-race.fixture';

const CONTENT_PATH = (enrollmentTarget: string, stableLessonId: string): string =>
  `/api/v1/learning/enrollments/${enrollmentTarget}/lessons/${stableLessonId}/content`;

const FILE_BYTES = Buffer.from('MDI-002 transparent test file', 'utf8');
const DOCUMENT: SanitizedMarkdown = {
  blocks: [{ kind: 'paragraph', children: [{ kind: 'text', value: 'Protected lesson text.' }] }],
};
type AdmitProtectedLesson = (
  input: ProtectedLessonDeliveryInput,
) => Promise<LearningProtectedLessonDeliveryResult>;
type CatalogBindingDatabase = {
  readonly source: DataSource;
  readonly schema: string;
  close(): Promise<void>;
};
type FixtureContentKind = Extract<LearningContentKind, 'TEXT' | 'VIDEO'>;

describe('MDI-002 protected lesson content HTTP', () => {
  let database: LearningDatabase;
  let app: INestApplication;
  let admit: jest.MockedFunction<AdmitProtectedLesson>;
  let reader: jest.Mocked<MediaProtectedFileReaderPort>;

  beforeAll(async () => {
    database = await startLearningDatabase();
  });

  beforeEach(async () => {
    admit = jest.fn();
    reader = {
      inspect: jest.fn(),
      open: jest.fn(),
    };
    app = await mount(admit, reader);
  });

  afterEach(async () => {
    await app?.close();
  });

  afterAll(async () => {
    await database?.close();
  });

  it('MDI2-AC-05: requires authentication before admission and never discloses file metadata', async () => {
    const response = await request(app.getHttpServer())
      .get(CONTENT_PATH(randomUUID(), randomUUID()))
      .expect(401);

    expectPrivateProblem(response, 'AUTHENTICATION_REQUIRED');
    expect(admit).not.toHaveBeenCalled();
    expect(reader.inspect).not.toHaveBeenCalled();
    expectNoFileMetadata(response);
  });

  it('MDI2-AC-05: validates non-Range selectors as 400 before the delivery port', async () => {
    const actor = await authenticateLearningActor(app, database.source);
    const response = await withIdentity(
      request(app.getHttpServer()).get(CONTENT_PATH('not-a-uuid', randomUUID())),
      actor,
    ).expect(400);

    expectPrivateProblem(response, 'REQUEST_INVALID');
    expect(admit).not.toHaveBeenCalled();
    expect(reader.inspect).not.toHaveBeenCalled();
    expectNoFileMetadata(response);
  });

  it.each([
    ['malformed JSON', '{', 400, 'REQUEST_INVALID'],
    [
      'oversized JSON',
      JSON.stringify({ padding: 'x'.repeat(128 * 1024) }),
      413,
      'PAYLOAD_TOO_LARGE',
    ],
  ] as const)(
    'MDI2-AC-05: marks parser-level %s failure on protected content private and no-store',
    async (_label, body, status, code) => {
      const response = await request(app.getHttpServer())
        .get(CONTENT_PATH(randomUUID(), randomUUID()))
        .set('Content-Type', 'application/json')
        .send(body)
        .expect(status);

      expect(response.headers['cache-control']).toBe('private, no-store');
      expectPrivateProblem(response, code);
      expect(admit).not.toHaveBeenCalled();
      expect(reader.inspect).not.toHaveBeenCalled();
      expect(reader.open).not.toHaveBeenCalled();
      expectNoFileMetadata(response);
    },
  );

  it('MDI2-AC-05: keeps parser-level cache policy isolated from unrelated routes', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/hello')
      .set('Content-Type', 'application/json')
      .send('{')
      .expect(400);

    expect(response.headers['cache-control']).toBeUndefined();
    expectProblem(response, 'REQUEST_INVALID');
  });

  it.each([
    ['TARGET_HIDDEN', 404, 'LEARNING_TARGET_NOT_FOUND'],
    ['MEMBERSHIP_DENIED', 404, 'LESSON_NOT_AVAILABLE'],
    ['RESTRICTION_DENIED', 403, 'LEARNING_ACCESS_DENIED'],
    ['BINDING_ABSENT', 404, 'LESSON_CONTENT_NOT_AVAILABLE'],
    ['BINDING_NOT_READY', 404, 'LESSON_CONTENT_NOT_AVAILABLE'],
  ] as const)('MDI2-AC-01/03: maps %s without opening a reader', async (denial, status, code) => {
    const actor = await authenticateLearningActor(app, database.source);
    admit.mockResolvedValueOnce({ kind: 'DENIED', denial });

    const response = await withIdentity(
      request(app.getHttpServer()).get(CONTENT_PATH(randomUUID(), randomUUID())),
      actor,
    ).expect(status);

    expectPrivateProblem(response, code);
    expect(reader.inspect).not.toHaveBeenCalled();
    expect(reader.open).not.toHaveBeenCalled();
    expectNoFileMetadata(response);
  });

  it.each([
    ['CONTENT_NOT_AVAILABLE' as const, 404, 'LESSON_CONTENT_NOT_AVAILABLE'],
    ['UNAVAILABLE' as const, 503, 'LESSON_DELIVERY_UNAVAILABLE'],
  ])('MDI2-AC-03: hides %s without file metadata', async (kind, status, code) => {
    const actor = await authenticateLearningActor(app, database.source);
    admit.mockResolvedValueOnce({ kind });

    const response = await withIdentity(
      request(app.getHttpServer()).get(CONTENT_PATH(randomUUID(), randomUUID())),
      actor,
    ).expect(status);

    expectPrivateProblem(response, code);
    expect(reader.inspect).not.toHaveBeenCalled();
    expectNoFileMetadata(response);
  });

  it('MDI2-AC-01/05: returns admitted TEXT only in the JSON envelope', async () => {
    const actor = await authenticateLearningActor(app, database.source);
    admit.mockResolvedValueOnce(admittedText());

    const response = await withIdentity(
      request(app.getHttpServer()).get(CONTENT_PATH(randomUUID(), randomUUID())),
      actor,
    ).expect(200);

    expect(response.body).toEqual({ data: { contentKind: 'TEXT', document: DOCUMENT } });
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(reader.inspect).not.toHaveBeenCalled();
    expect(reader.open).not.toHaveBeenCalled();
  });

  it('MDI2-AC-01: reaches the normal AppModule admission against isolated PostgreSQL for an acquired legacy TEXT binding', async () => {
    const realApp = await mountReal();
    try {
      const actor = await authenticateLearningActor(realApp, database.source);
      const fixture = await seedLegacyText(actor.id);

      const response = await withIdentity(
        request(realApp.getHttpServer()).get(
          CONTENT_PATH(fixture.enrollmentTarget, fixture.lessonId),
        ),
        actor,
      ).expect(200);

      expect(response.body).toEqual({
        data: {
          contentKind: 'TEXT',
          document: {
            blocks: [{ kind: 'paragraph', children: [{ kind: 'text', value: 'Lesson' }] }],
          },
        },
      });
      expect(response.headers['cache-control']).toBe('private, no-store');
    } finally {
      await realApp.close();
    }
  });

  it('MDI2-AC-02: keeps an admitted file descriptor frozen while a later revoke denies a fresh HTTP request', async () => {
    const reader = testRaceReader();
    const real = await mountRealWithReader(reader);
    const inspectReached = testLatch();
    let first: Promise<Response> | undefined;
    let revokeRunner: QueryRunner | undefined;
    try {
      const actor = await authenticateLearningActor(real, database.source);
      const fixture = await seedProtectedRaceFile(database, actor.id);
      configureRaceReader(reader, fixture, inspectReached);
      first = withIdentity(
        request(real.getHttpServer()).get(CONTENT_PATH(fixture.enrollmentTarget, fixture.lessonId)),
        actor,
      ).then((response) => response);
      await awaitTestLatch(inspectReached, diagnosticLatchOperation(first, reader));

      revokeRunner = database.source.createQueryRunner();
      await revokeRunner.connect();
      await revokeRunner.startTransaction();
      await revokeRunner.query("SET LOCAL statement_timeout = '5s'");
      const revokerPid = await backendPid(revokeRunner);
      expect(revokerPid).toBeGreaterThan(0);
      const enrollment = await revokeRunner.manager.query<
        readonly { readonly enrollment_id: string }[]
      >(
        `SELECT enrollment_id FROM ${database.schema}.learning_enrollments WHERE enrollment_id = $1 FOR UPDATE`,
        [fixture.enrollmentTarget],
      );
      expect(enrollment).toStrictEqual([{ enrollment_id: fixture.enrollmentTarget }]);
      await revokeRunner.manager.query(
        `UPDATE ${database.schema}.learning_enrollments
         SET status = 'REVOKED', revoked_at = clock_timestamp(),
             revocation_source_order_id = captured_order_id, revocation_source_event_id = $2
         WHERE enrollment_id = $1`,
        [fixture.enrollmentTarget, randomUUID()],
      );
      await revokeRunner.commitTransaction();
      expect(reader.open).not.toHaveBeenCalled();

      inspectReached.release();
      const delivered = await first;
      expect(delivered.status).toBe(200);
      expect(delivered.body).toEqual(fixture.bytes);
      expect(delivered.headers['cache-control']).toBe('private, no-store');
      expect(delivered.headers['content-disposition']).toContain('attachment');
      expect(reader.open).toHaveBeenCalledTimes(1);
      expectExactRaceDescriptor(reader.open.mock.calls[0]?.[0], fixture);

      const fresh = await withIdentity(
        request(real.getHttpServer()).get(CONTENT_PATH(fixture.enrollmentTarget, fixture.lessonId)),
        actor,
      ).expect(404);
      expectPrivateProblem(fresh, 'LEARNING_TARGET_NOT_FOUND');
      expect(reader.inspect).toHaveBeenCalledTimes(1);
      expect(reader.open).toHaveBeenCalledTimes(1);
      expectNoFileMetadata(fresh);
    } finally {
      inspectReached.release();
      if (revokeRunner?.isTransactionActive) await revokeRunner.rollbackTransaction();
      if (revokeRunner !== undefined && !revokeRunner.isReleased) await revokeRunner.release();
      await Promise.allSettled([first]);
      await real.close();
    }
  });

  it('MDI2-AC-02: lets a committed Catalog restriction deny before the real route inspects or opens bytes', async () => {
    const reader = testRaceReader();
    const real = await mountRealWithReader(reader);
    const restrictionCommitted = testLatch();
    let restriction: WriterTicket<void> | undefined;
    let requestPromise: Promise<Response> | undefined;
    try {
      const actor = await authenticateLearningActor(real, database.source);
      const fixture = await seedProtectedRaceFile(database, actor.id);
      configureRaceReader(reader, fixture);
      restriction = await startWriterTransaction(database.source, async (manager) => {
        await restrictLearningCourse(manager, fixture.course);
        await restrictionCommitted.pause();
      });
      await awaitTestLatch(restrictionCommitted, restriction.promise);
      requestPromise = withIdentity(
        request(real.getHttpServer()).get(CONTENT_PATH(fixture.enrollmentTarget, fixture.lessonId)),
        actor,
      ).then((response) => response);
      await expectDatabaseBlock(
        database.source,
        null,
        restriction.pid,
        /catalog_courses[\s\S]*for (update|share)/u,
      );
      expect(reader.inspect).not.toHaveBeenCalled();
      expect(reader.open).not.toHaveBeenCalled();

      restrictionCommitted.release();
      await expect(restriction.promise).resolves.toBeUndefined();
      const denied = await requestPromise;
      expect(denied.status).toBe(403);
      expectPrivateProblem(denied, 'LEARNING_ACCESS_DENIED');
      expect(reader.inspect).not.toHaveBeenCalled();
      expect(reader.open).not.toHaveBeenCalled();
      expectNoFileMetadata(denied);
    } finally {
      restrictionCommitted.release();
      await Promise.allSettled([restriction?.promise, requestPromise]);
      await real.close();
    }
  });

  it('MDI2-AC-05: serves a labelled admitted whole file with attachment and no-store headers', async () => {
    const actor = await authenticateLearningActor(app, database.source);
    admit.mockResolvedValueOnce(admittedFile());
    reader.inspect.mockResolvedValueOnce({
      kind: 'READY',
      byteLength: FILE_BYTES.length,
      wholeSupported: true,
      rangeSupported: true,
    });
    reader.open.mockResolvedValueOnce({ kind: 'OPEN', body: Readable.from([FILE_BYTES]) });

    const response = await withIdentity(
      request(app.getHttpServer()).get(CONTENT_PATH(randomUUID(), randomUUID())),
      actor,
    ).expect(200);

    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.headers['content-disposition']).toBe('attachment');
    expect(response.headers['content-length']).toBe(String(FILE_BYTES.length));
    expect(response.headers['accept-ranges']).toBe('bytes');
    expect(response.headers['content-range']).toBeUndefined();
    expect(reader.open).toHaveBeenCalledWith(expect.any(Object), undefined);
  });

  it('MDI2-AC-05: admits a proven byte range as 206 and sends its inclusive interval to the reader', async () => {
    const actor = await authenticateLearningActor(app, database.source);
    admit.mockResolvedValueOnce(admittedFile());
    reader.inspect.mockResolvedValueOnce({
      kind: 'READY',
      byteLength: FILE_BYTES.length,
      wholeSupported: true,
      rangeSupported: true,
    });
    reader.open.mockResolvedValueOnce({
      kind: 'OPEN',
      body: Readable.from([FILE_BYTES.subarray(2, 6)]),
    });

    const response = await withIdentity(
      request(app.getHttpServer())
        .get(CONTENT_PATH(randomUUID(), randomUUID()))
        .set('Range', 'bytes=2-5'),
      actor,
    ).expect(206);

    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.headers['content-disposition']).toBe('attachment');
    expect(response.headers['accept-ranges']).toBe('bytes');
    expect(response.headers['content-range']).toBe(`bytes 2-5/${FILE_BYTES.length}`);
    expect(response.headers['content-length']).toBe('4');
    expect(reader.open).toHaveBeenCalledWith(expect.any(Object), { start: 2, end: 5 });
  });

  it('MDI2-AC-05: documents PDF and video binary content for a 206 file interval', () => {
    const document = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().setTitle('Udemy Personal Backend').build(),
    );
    const response =
      document.paths[
        '/api/v1/learning/enrollments/{enrollmentTarget}/lessons/{stableLessonId}/content'
      ]?.get?.responses['206'];

    expect(response).toMatchObject({
      content: {
        'application/pdf': { schema: { type: 'string', format: 'binary' } },
        'video/mp4': { schema: { type: 'string', format: 'binary' } },
      },
      headers: {
        'Accept-Ranges': expect.any(Object),
        'Cache-Control': expect.any(Object),
        'Content-Disposition': expect.any(Object),
        'Content-Range': expect.any(Object),
      },
    });
  });

  it('MDI2-AC-05: turns a reader error before bytes into a private unavailable problem', async () => {
    const actor = await authenticateLearningActor(app, database.source);
    admit.mockResolvedValueOnce(admittedFile());
    reader.inspect.mockResolvedValueOnce({
      kind: 'READY',
      byteLength: FILE_BYTES.length,
      wholeSupported: true,
      rangeSupported: true,
    });
    reader.open.mockResolvedValueOnce({ kind: 'OPEN', body: failingBody() });

    const response = await withIdentity(
      request(app.getHttpServer()).get(CONTENT_PATH(randomUUID(), randomUUID())),
      actor,
    ).expect(503);

    expectPrivateProblem(response, 'LESSON_DELIVERY_UNAVAILABLE');
    expectNoFileMetadata(response);
  });

  it.each([
    ['whole file', undefined],
    ['byte range', 'bytes=0-3'],
  ] as const)(
    'MDI2-AC-05: destroys the opened %s reader after a client disconnect',
    async (_label, range) => {
      const actor = await authenticateLearningActor(app, database.source);
      const source = disconnectableBody(FILE_BYTES.subarray(0, 1));
      const sourceClosed = closeOf(source);
      admit.mockResolvedValueOnce(admittedFile());
      reader.inspect.mockResolvedValueOnce({
        kind: 'READY',
        byteLength: FILE_BYTES.length,
        wholeSupported: true,
        rangeSupported: true,
      });
      reader.open.mockResolvedValueOnce({ kind: 'OPEN', body: source });

      await abortAfterFirstBodyChunk(
        app,
        actor.cookie,
        CONTENT_PATH(randomUUID(), randomUUID()),
        range,
      );

      await expect(
        awaitLatchWithin(sourceClosed, 'Expected disconnected protected body to close.'),
      ).resolves.toBeUndefined();
      expect(reader.open).toHaveBeenCalledWith(
        expect.any(Object),
        range === undefined ? undefined : { start: 0, end: 3 },
      );
      expect(source.destroyed).toBe(true);
    },
  );

  it('MDI2-AC-05: destroys a body opened after its client disconnects before open resolves', async () => {
    const actor = await authenticateLearningActor(app, database.source);
    const openReached = testLatch();
    const source = disconnectableBody(FILE_BYTES.subarray(0, 1));
    const sourceClosed = closeOf(source);
    admit.mockResolvedValueOnce(admittedFile());
    reader.inspect.mockResolvedValueOnce({
      kind: 'READY',
      byteLength: FILE_BYTES.length,
      wholeSupported: true,
      rangeSupported: true,
    });
    reader.open.mockImplementationOnce(async () => {
      await openReached.pause();
      return { kind: 'OPEN', body: source };
    });

    const path = CONTENT_PATH(randomUUID(), randomUUID());
    const responseClosed = closeOfProtectedResponse(app, path);
    const client = await startProtectedDownload(app, actor.cookie, path);
    try {
      await awaitLatchWithin(openReached.reached, 'Expected the protected reader open operation.');
      client.once('error', () => undefined);
      client.destroy();
      await awaitLatchWithin(responseClosed, 'Expected the disconnected server response to close.');
      openReached.release();

      await expect(
        awaitLatchWithin(sourceClosed, 'Expected late-opened disconnected body to close.'),
      ).resolves.toBeUndefined();
      expect(reader.open).toHaveBeenCalledTimes(1);
      expect(source.destroyed).toBe(true);
    } finally {
      client.destroy();
      openReached.release();
    }
  });

  it('MDI2-AC-05: evaluates malformed Range only after proven capability and maps it to 416', async () => {
    const actor = await authenticateLearningActor(app, database.source);
    admit.mockResolvedValueOnce(admittedFile());
    reader.inspect.mockResolvedValueOnce({
      kind: 'READY',
      byteLength: FILE_BYTES.length,
      wholeSupported: true,
      rangeSupported: true,
    });

    const response = await withIdentity(
      request(app.getHttpServer())
        .get(CONTENT_PATH(randomUUID(), randomUUID()))
        .set('Range', 'bytes=not-a-range'),
      actor,
    ).expect(416);

    expectPrivateProblem(response, 'LESSON_RANGE_NOT_SATISFIABLE');
    expect(reader.inspect).toHaveBeenCalledTimes(1);
    expect(reader.open).not.toHaveBeenCalled();
    expectNoFileMetadata(response);
  });

  it('MDI2-AC-03/05: keeps unavailable whole and range capabilities closed without bytes or metadata', async () => {
    const actor = await authenticateLearningActor(app, database.source);
    admit.mockResolvedValueOnce(admittedFile());
    reader.inspect.mockResolvedValueOnce({ kind: 'UNAVAILABLE' });

    const whole = await withIdentity(
      request(app.getHttpServer()).get(CONTENT_PATH(randomUUID(), randomUUID())),
      actor,
    ).expect(503);
    expectPrivateProblem(whole, 'LESSON_DELIVERY_UNAVAILABLE');
    expectNoFileMetadata(whole);

    admit.mockResolvedValueOnce(admittedFile());
    reader.inspect.mockResolvedValueOnce({
      kind: 'READY',
      byteLength: FILE_BYTES.length,
      wholeSupported: true,
      rangeSupported: false,
    });
    const ranged = await withIdentity(
      request(app.getHttpServer())
        .get(CONTENT_PATH(randomUUID(), randomUUID()))
        .set('Range', 'bytes=0-1'),
      actor,
    ).expect(503);
    expectPrivateProblem(ranged, 'LESSON_RANGE_UNAVAILABLE');
    expectNoFileMetadata(ranged);
    expect(reader.open).not.toHaveBeenCalled();
  });

  it('MDI2-AC-03: maps the post-admission exact object absence to hidden content without opening bytes', async () => {
    const actor = await authenticateLearningActor(app, database.source);
    admit.mockResolvedValueOnce(admittedFile());
    reader.inspect.mockResolvedValueOnce({ kind: 'OBJECT_ABSENT' });

    const response = await withIdentity(
      request(app.getHttpServer()).get(CONTENT_PATH(randomUUID(), randomUUID())),
      actor,
    ).expect(404);

    expectPrivateProblem(response, 'LESSON_CONTENT_NOT_AVAILABLE');
    expect(reader.open).not.toHaveBeenCalled();
    expectNoFileMetadata(response);
  });

  it('MDI2-AC-05: does not fall back from an unavailable whole read to an independently proven range read', async () => {
    const actor = await authenticateLearningActor(app, database.source);
    admit.mockResolvedValueOnce(admittedFile());
    reader.inspect.mockResolvedValueOnce({
      kind: 'READY',
      byteLength: FILE_BYTES.length,
      wholeSupported: false,
      rangeSupported: true,
    });

    const whole = await withIdentity(
      request(app.getHttpServer()).get(CONTENT_PATH(randomUUID(), randomUUID())),
      actor,
    ).expect(503);
    expectPrivateProblem(whole, 'LESSON_DELIVERY_UNAVAILABLE');
    expectNoFileMetadata(whole);
    expect(reader.open).not.toHaveBeenCalled();

    admit.mockResolvedValueOnce(admittedFile());
    reader.inspect.mockResolvedValueOnce({
      kind: 'READY',
      byteLength: FILE_BYTES.length,
      wholeSupported: false,
      rangeSupported: true,
    });
    reader.open.mockResolvedValueOnce({
      kind: 'OPEN',
      body: Readable.from([FILE_BYTES.subarray(0, 2)]),
    });

    const ranged = await withIdentity(
      request(app.getHttpServer())
        .get(CONTENT_PATH(randomUUID(), randomUUID()))
        .set('Range', 'bytes=0-1'),
      actor,
    ).expect(206);
    expect(ranged.headers['content-range']).toBe(`bytes 0-1/${FILE_BYTES.length}`);
    expect(reader.open).toHaveBeenCalledWith(expect.any(Object), { start: 0, end: 1 });
  });

  it('MDI2-AC-03/05: rejects a post-admission reader length mismatch before parsing a requested Range', async () => {
    const actor = await authenticateLearningActor(app, database.source);
    admit.mockResolvedValueOnce(admittedFile());
    reader.inspect.mockResolvedValueOnce({
      kind: 'READY',
      byteLength: FILE_BYTES.length + 1,
      wholeSupported: true,
      rangeSupported: true,
    });

    const response = await withIdentity(
      request(app.getHttpServer())
        .get(CONTENT_PATH(randomUUID(), randomUUID()))
        .set('Range', 'bytes=0-1'),
      actor,
    ).expect(503);

    expectPrivateProblem(response, 'LESSON_DELIVERY_UNAVAILABLE');
    expect(reader.open).not.toHaveBeenCalled();
    expectNoFileMetadata(response);
  });

  async function mount(
    delivery: AdmitProtectedLesson,
    protectedReader: MediaProtectedFileReaderPort,
  ): Promise<INestApplication> {
    configureTestEnvironment();
    const module = await NestTest.createTestingModule({ imports: [AppModule] })
      .overrideProvider(LEARNING_PROTECTED_LESSON_DELIVERY_PORT)
      .useValue({ admit: delivery })
      .overrideProvider(MEDIA_PROTECTED_FILE_READER_PORT)
      .useValue(protectedReader)
      .compile();
    const mounted = module.createNestApplication({ logger: false });
    configureApplication(mounted);
    await mounted.init();
    return mounted;
  }

  async function mountReal(): Promise<INestApplication> {
    configureTestEnvironment();
    const module = await NestTest.createTestingModule({ imports: [AppModule] }).compile();
    const mounted = module.createNestApplication({ logger: false });
    configureApplication(mounted);
    await mounted.init();
    return mounted;
  }

  async function mountRealWithReader(
    protectedReader: MediaProtectedFileReaderPort,
  ): Promise<INestApplication> {
    configureTestEnvironment();
    const module = await NestTest.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MEDIA_PROTECTED_FILE_READER_PORT)
      .useValue(protectedReader)
      .compile();
    const mounted = module.createNestApplication({ logger: false });
    configureApplication(mounted);
    await mounted.init();
    return mounted;
  }

  function configureTestEnvironment(): void {
    const options = database.source.options;
    if (options.type !== 'postgres' || typeof options.password !== 'string') {
      throw new Error('MDI-002 HTTP test requires the disposable PostgreSQL fixture.');
    }
    jest.replaceProperty(process, 'env', {
      ...process.env,
      NODE_ENV: 'test',
      CORS_ALLOWED_ORIGINS: LEARNING_ORIGIN,
      IDENTITY_THROTTLE_HMAC_SECRET: randomBytes(32).toString('base64url'),
      DATABASE_HOST: options.host,
      DATABASE_PORT: String(options.port),
      DATABASE_USERNAME: options.username,
      DATABASE_PASSWORD: options.password,
      DATABASE_NAME: options.database,
      DATABASE_SCHEMA: options.schema,
    });
  }

  async function seedLegacyText(
    actorId: string,
  ): Promise<{ enrollmentTarget: string; lessonId: string }> {
    const lessonId = randomUUID();
    const provenance = `mdi002-http-${randomUUID()}`;
    const course = await publishInitialFixture(database.source, [
      { id: lessonId, title: 'Protected legacy text', order: 0, provenance },
    ]);
    const grant = await database.source.transaction((manager) =>
      LearningCapturedAcquisitionScopeFactory.withManager({
        manager,
      }).scope.grantCapturedAcquisition.grantCapturedAcquisition({
        ...captureFor(actorId, course),
      }),
    );
    expect(grant.outcome).toBe('CREATED');
    if (grant.outcome !== 'CREATED')
      throw new Error('Expected the acquired course fixture to be created.');
    const binding = {
      ...newBindingLesson('TEXT'),
      stableLessonId: lessonId,
      contentProvenanceId: provenance,
    };
    await insertMediaAssociation(
      {
        source: database.source,
        schema: database.schema,
        close: database.close,
      } satisfies CatalogBindingDatabase,
      {
        courseId: course.id,
        ownerId: course.ownerId,
        catalogSnapshotId: course.revisionId,
        lesson: binding,
      },
      binding,
    );
    await database.source.transaction((manager) =>
      TypeOrmCatalogMediaBindingFactory.withManager(manager).sealService.sealForAcquisition({
        catalogSnapshotId: course.revisionId,
      }),
    );
    return { enrollmentTarget: grant.enrollmentId, lessonId };
  }
});

function admittedText(): LearningProtectedLessonDeliveryResult {
  return {
    kind: 'ADMITTED',
    descriptor: {
      ...descriptor('TEXT'),
      media: { kind: 'READY_TEXT', document: DOCUMENT },
    },
  };
}

function admittedFile(): LearningProtectedLessonDeliveryResult {
  return {
    kind: 'ADMITTED',
    descriptor: {
      ...descriptor('VIDEO'),
      media: {
        kind: 'READY_FILE',
        generationId: randomUUID(),
        receiptId: randomUUID(),
        objectIdentity: `test-media/${randomUUID()}`,
        sha256: 'a'.repeat(64),
        byteLength: FILE_BYTES.length,
      },
    },
  };
}

function descriptor(contentKind: FixtureContentKind) {
  return {
    enrollmentTarget: randomUUID(),
    courseId: randomUUID(),
    acquiredCourseRevisionId: randomUUID(),
    authorizedContentRevisionId: randomUUID(),
    stableLessonId: randomUUID(),
    contentProvenanceId: randomUUID(),
    contentRef: randomUUID(),
    contentKind,
    lessonContentVersion: 1,
  } as const;
}

function testRaceReader(): jest.Mocked<MediaProtectedFileReaderPort> {
  return {
    inspect: jest.fn(),
    open: jest.fn(),
  };
}

function configureRaceReader(
  reader: jest.Mocked<MediaProtectedFileReaderPort>,
  fixture: ProtectedRaceFileFixture,
  inspectReached?: TestLatch,
): void {
  reader.inspect.mockImplementation(async (file) => {
    expectExactRaceDescriptor(file, fixture);
    if (inspectReached !== undefined) await inspectReached.pause();
    return {
      kind: 'READY',
      byteLength: fixture.bytes.length,
      wholeSupported: true,
      rangeSupported: true,
    };
  });
  reader.open.mockImplementation(async (file, interval) => {
    expectExactRaceDescriptor(file, fixture);
    expect(interval).toBeUndefined();
    return { kind: 'OPEN', body: Readable.from([fixture.bytes]) };
  });
}

function expectExactRaceDescriptor(
  actual: MediaProtectedFileDescriptor | undefined,
  fixture: ProtectedRaceFileFixture,
): void {
  expect(actual).toStrictEqual({
    contentKind: 'VIDEO',
    kind: 'READY_FILE',
    generationId: fixture.generationId,
    receiptId: fixture.receiptId,
    objectIdentity: fixture.objectIdentity,
    sha256: fixture.sha256,
    byteLength: fixture.bytes.length,
  });
}

async function diagnosticLatchOperation(
  operation: Promise<Response>,
  reader: jest.Mocked<MediaProtectedFileReaderPort>,
): Promise<Response> {
  const response = await operation;
  if (reader.inspect.mock.calls.length !== 0)
    throw new Error(
      `Protected file request completed after reader inspection: ${response.status} ${JSON.stringify(
        reader.inspect.mock.calls[0]?.[0],
      )}.`,
    );
  const code =
    typeof response.body === 'object' && response.body !== null && 'code' in response.body
      ? String(response.body.code)
      : 'NO_PROBLEM_CODE';
  throw new Error(
    `Protected file request completed before reader inspection: ${response.status} ${code}.`,
  );
}

function expectPrivateProblem(response: Response, code: string): void {
  expect(response.headers['cache-control']).toBe('private, no-store');
  expectProblem(response, code);
}

function expectProblem(response: Response, code: string): void {
  expect(response.type).toBe('application/problem+json');
  expect(response.body).toMatchObject({ code, status: response.status });
}

function expectNoFileMetadata(response: Response): void {
  // Problem JSON may legitimately have its own framing Content-Length.  The
  // protected file length is never asserted or exposed through file headers.
  expect(response.headers['content-range']).toBeUndefined();
  expect(response.headers['accept-ranges']).toBeUndefined();
  expect(response.headers['content-disposition']).toBeUndefined();
}

function disconnectableBody(chunk: Buffer): Readable {
  let emitted = false;
  return new Readable({
    read(): void {
      if (emitted) return;
      emitted = true;
      this.push(chunk);
    },
  });
}

function failingBody(): Readable {
  return new Readable({
    read(): void {
      this.destroy(new Error('Synthetic protected reader failure.'));
    },
  });
}

function closeOf(stream: Readable): Promise<void> {
  return new Promise((resolve) => {
    stream.once('close', resolve);
  });
}

function closeOfProtectedResponse(application: INestApplication, path: string): Promise<void> {
  const server = application.getHttpServer();
  return new Promise((resolve) => {
    const observe = (request: IncomingMessage, response: ServerResponse): void => {
      if (request.url !== path) return;
      server.off('request', observe);
      response.once('close', resolve);
    };
    server.on('request', observe);
  });
}

async function awaitLatchWithin(latch: Promise<void>, message: string): Promise<void> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      latch,
      new Promise<void>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), 5000);
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

async function abortAfterFirstBodyChunk(
  application: INestApplication,
  cookie: string,
  path: string,
  range: string | undefined,
): Promise<void> {
  const client = await startProtectedDownload(application, cookie, path, range);
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Expected protected download to emit a body chunk before timeout.'));
      }, 5000);
      client.once('response', (response) => {
        response.once('data', () => {
          clearTimeout(timer);
          client.destroy();
          resolve();
        });
        response.once('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
      });
      client.once('error', () => undefined);
    });
  } finally {
    client.destroy();
  }
}

async function startProtectedDownload(
  application: INestApplication,
  cookie: string,
  path: string,
  range?: string,
): Promise<ClientRequest> {
  await application.listen(0, '127.0.0.1');
  const address = application.getHttpServer().address();
  if (address === null || typeof address === 'string') {
    throw new Error('Expected the isolated HTTP application to listen on a TCP address.');
  }
  const headers: Record<string, string> = { Cookie: cookie };
  if (range !== undefined) headers.Range = range;
  return createHttpRequest({
    hostname: '127.0.0.1',
    port: (address as AddressInfo).port,
    path,
    method: 'GET',
    headers,
  }).end();
}
