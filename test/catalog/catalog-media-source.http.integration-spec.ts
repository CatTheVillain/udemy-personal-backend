import { createHash, randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { inflateSync } from 'node:zlib';

import type { INestApplication } from '@nestjs/common';
import { Test as NestTest } from '@nestjs/testing';
import request, { type Response, type Test } from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../src/app.module';
import { configureApplication } from '../../src/main';
import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import type {
  MediaAdmitFileCommand,
  MediaFileKind,
  MediaIngestResult,
  MediaValidatedFile,
} from '../../src/modules/media/application/contracts/media-ingest.contracts';
import {
  MEDIA_INGEST_PERSISTENCE_PORT,
  type MediaIngestPersistencePort,
} from '../../src/modules/media/application/interfaces/media-ingest-persistence.port';
import {
  MEDIA_SOURCE_INGRESS_PORT,
  type MediaSourceIngressPort,
  type MediaSpoolReservation,
} from '../../src/modules/media/application/interfaces/media-source-ingress.port';
import {
  MEDIA_STORAGE_PORT,
  type MediaStoragePort,
  type MediaStoragePutOutcome,
  type MediaStorageReceipt,
  type MediaStorageVerification,
} from '../../src/modules/media/application/interfaces/media-storage.port';
import { MediaIngestService } from '../../src/modules/media/application/services/media-ingest.service';
import { Mp4StructureValidator } from '../../src/modules/media/infrastructure/ingress/mp4-structure-validator';
import { TypeOrmMediaOwnerIngestLeaseRepository } from '../../src/modules/media/infrastructure/persistence/repositories/typeorm-media-owner-ingest-lease.repository';
import {
  EMPTY_VIDEO_WITH_AUDIO,
  FRAGMENTED_VIDEO,
  ORDINARY_VIDEO,
} from '../fixtures/catalog-media-mp4.fixture';
import { readMediaMemberships } from '../fixtures/catalog-media-source.fixture';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  type IsolatedPostgresPlan,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';

const ORIGIN = 'http://localhost:4200';
const OPERATION = 'X-Media-Upload-Operation';
const PASSWORD = 'literal valid password';
// One 16x16 MPEG-4 video frame produced by FFmpeg and confirmed by ffprobe.
const VIDEO = inflateSync(
  Buffer.from(
    'eJyVUkFr1UAQ/jbxWRELKYb2CVIiVhBEsPIUPCiFXnoQPCkevKRvNzY087LszgvVg+zBgx78L4LowXMv/gTxD/gPPFZ2k9emUQsOGYaZnXzz7TcLICv4lS5tTUAEH0tb3y9tfZf0ZBOIflFdNwAqavYkTln8MwQRvhM7lfyZb+FMi4BonU2+D+AF74eZ8Rno/zc36RziK8kyB5CRHN6rZfj0MITbe7Iyi5OmlKrf+ayUqt7JZ7JSvkcoKmcFgLShANqnsCHbs6vSqKJH8dLcVFkn4w3LuxWA75at7PV8Iz1p/ilAggQ7QPDQcfFx3kwz0url5O9SjY+OADxRVlqfxs65RxA455y7k62E0vKW95Fzbh0QHz27z+8vt+NFhsMP77CMt1E6Pe+cE5GnoXOrO4Le0102jB6Y77HMtk/dsp328tSyfT28nuVp3ctvUqMO/ObYhLgQZSjMw7lkv+F7pEL0dq2/TZKlybX2gh/bhbKynrSmuvZbSqg4fh5+wHM2ua9vcFt/cDI4XuuezopoKykXkgesxmzmMwCj7r8DrxyAKyRzBsQnJEuA+LI6Gl//8QbANhXGs7/Fhck7sAXmADteE2FyQoVZCLb9G/+Gdzk=',
    'base64',
  ),
);
const VIDEO_SHA = '5a30addcddca63541394a229c949d4e88980c13bb6e9958e930fa49d69cf3af6';

interface Actor {
  readonly cookie: string;
  readonly csrf: string;
  readonly userId: string;
}

interface Draft {
  readonly courseId: string;
  readonly revisionId: string;
}

interface FileTarget extends Draft {
  readonly stableLessonId: string;
  readonly operationLocator: string;
  readonly kind: MediaFileKind;
}

type CatalogRaceOrder = 'catalog-first' | 'finalizer-first';

interface CatalogRaceResult {
  readonly upload: Response;
  readonly catalog: Response;
  readonly beforeFinalization: OperationFacts;
}

interface CatalogRevisionState {
  readonly lifecycle: string;
  readonly current_initial_candidate_id: string;
}

interface OperationFacts {
  readonly state: string;
  readonly admission_count: number;
  readonly put_count: number;
  readonly head_count: number;
  readonly receipt_kind: string | null;
  readonly receipt_byte_length: number | null;
  readonly receipt_sha256: string | null;
  readonly receipt_marker: string | null;
  readonly receipt_accepted_at: Date | null;
  readonly fence: string | null;
  readonly verified_at: Date | null;
  readonly object_key_suffix: string;
  readonly storage_marker: string;
  readonly get_authorized: boolean;
}

interface OwnerLease {
  readonly admission_token: string;
}

interface AdmissionCommitBarrier {
  readonly reached: Promise<void>;
  finish(): Promise<void>;
}

type AdmissionCommitOutcome = 'commit' | 'rollback' | 'release-error';

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function validMp4(bytes: Buffer, signal: AbortSignal): Promise<boolean> {
  return new Mp4StructureValidator().accepts(
    {
      byteLength: bytes.length,
      read: async (position, length) => bytes.subarray(position, position + length),
    },
    signal,
  );
}

class BoundedTestIngress implements MediaSourceIngressPort {
  public reservations = 0;
  public validations = 0;

  public async reserve(
    kind: MediaFileKind,
    reservedLength: number,
  ): Promise<MediaSpoolReservation> {
    this.reservations += 1;
    if (reservedLength > 4096) throw new Error('Test ingress supports fixture bodies only.');
    let staged = Buffer.alloc(0);
    return {
      validate: async (body, expected, signal): Promise<MediaIngestResult<MediaValidatedFile>> => {
        this.validations += 1;
        if (kind === 'PDF') return { kind: 'refused', reason: 'UNAVAILABLE' };
        for await (const chunk of body) {
          signal.throwIfAborted();
          if (!Buffer.isBuffer(chunk) || staged.length + chunk.length > reservedLength) {
            return { kind: 'refused', reason: 'INVALID_INPUT' };
          }
          staged = Buffer.concat([staged, chunk]);
        }
        if (
          staged.length !== expected.byteLength ||
          sha256(staged) !== expected.sha256 ||
          !(await validMp4(staged, signal))
        ) {
          return { kind: 'refused', reason: 'INVALID_INPUT' };
        }
        return { kind: 'ok', value: { kind, byteLength: staged.length, sha256: sha256(staged) } };
      },
      openReadStream: () => Readable.from([staged]),
      release: async () => {
        staged = Buffer.alloc(0);
      },
    };
  }
}

interface StoredFile {
  readonly marker: string;
  readonly sha256: string;
  readonly length: number;
  readonly body: Buffer;
}

class ScriptedStorage implements MediaStoragePort {
  public readonly events: string[] = [];
  public readonly puts: MediaStorageReceipt[] = [];
  public readonly objects = new Map<string, StoredFile>();
  public beforePut: () => Promise<void> = async () => undefined;
  public afterHead: (signal: AbortSignal) => Promise<void> = async () => undefined;
  public afterGetAuthorization: (signal: AbortSignal) => Promise<void> = async () => undefined;
  public headUnavailable = false;
  public losePutAcknowledgment = false;
  public dropPutBeforeAcceptance = false;
  public getHashMismatch = false;

  public async putOnce(
    receipt: MediaStorageReceipt,
    body: Readable,
  ): Promise<MediaStoragePutOutcome> {
    this.events.push('PUT');
    this.puts.push(receipt);
    const chunks: Buffer[] = [];
    for await (const chunk of body) {
      if (!Buffer.isBuffer(chunk)) throw new Error('Expected source bytes.');
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    if (sha256(bytes) !== receipt.sha256 || bytes.length !== receipt.byteLength) {
      throw new Error('Declared receipt does not match uploaded bytes.');
    }
    await this.beforePut();
    if (this.dropPutBeforeAcceptance) return 'UNCERTAIN';
    if (this.objects.has(receipt.key)) return 'CONDITIONAL_REFUSAL';
    this.objects.set(receipt.key, {
      body: bytes,
      marker: receipt.marker,
      sha256: sha256(bytes),
      length: bytes.length,
    });
    return this.losePutAcknowledgment ? 'UNCERTAIN' : 'REPORTED_SUCCESS';
  }

  public async verify(
    receipt: MediaStorageReceipt,
    signal: AbortSignal,
    authorizeGet: () => Promise<boolean>,
  ): Promise<MediaStorageVerification> {
    this.events.push('HEAD');
    const object = this.objects.get(receipt.key);
    await this.afterHead(signal);
    if (this.headUnavailable) return 'UNAVAILABLE';
    if (object === undefined) return 'ABSENT';
    if (
      object.marker !== receipt.marker ||
      object.sha256 !== receipt.sha256 ||
      object.length !== receipt.byteLength
    ) {
      return 'MISMATCH';
    }
    if (!(await authorizeGet())) return 'UNAVAILABLE';
    await this.afterGetAuthorization(signal);
    signal.throwIfAborted();
    this.events.push('GET');
    const downloaded = this.getHashMismatch ? Buffer.alloc(object.length) : object.body;
    return sha256(downloaded) === receipt.sha256 ? 'VERIFIED' : 'MISMATCH';
  }
}

interface Latch {
  readonly reached: Promise<void>;
  open(): void;
}

function latch(): Latch {
  let open = (): void => undefined;
  const reached = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { reached, open };
}

function within<T>(work: Promise<T>, milliseconds = 10_000): Promise<T> {
  const deadline = AbortSignal.timeout(milliseconds);
  return Promise.race([
    work,
    new Promise<never>((_, reject) =>
      deadline.addEventListener('abort', () => reject(new Error('Test barrier timed out.'))),
    ),
  ]);
}

async function waitFor(observed: () => Promise<boolean>): Promise<void> {
  const deadline = AbortSignal.timeout(4000);
  while (!(await observed())) await delay(10, undefined, { signal: deadline });
}

describe('Mounted Catalog Media source ingest', () => {
  let primary: INestApplication;
  let secondary: INestApplication | undefined;
  let noStorage: INestApplication | undefined;
  let observer: DataSource;
  let plan: IsolatedPostgresPlan;
  let cleanup: (() => Promise<void>) | undefined;
  let owner: Actor;
  let storage: ScriptedStorage;
  let ingress: BoundedTestIngress;

  beforeAll(async () => {
    plan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(randomBytes(32).toString('hex'), await loopbackPort()),
    );
    const run = await startIsolatedPostgres(plan);
    cleanup = (): Promise<void> => run.cleanup();
    await run.migrate({ createDataSource: createIdentityDataSource });
    applyEnvironment(plan);
    observer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await observer.initialize();
  });

  beforeEach(async () => {
    storage = new ScriptedStorage();
    ingress = new BoundedTestIngress();
    primary = await mount(storage);
    owner = await instructor(primary, observer, plan.schemaName);
  });

  afterEach(async () => {
    await Promise.all([primary?.close(), secondary?.close(), noStorage?.close()]);
    secondary = undefined;
    noStorage = undefined;
  });

  afterAll(async () => {
    try {
      if (observer?.isInitialized) await observer.destroy();
    } finally {
      await cleanup?.();
    }
  });

  async function mount(adapter: ScriptedStorage | null): Promise<INestApplication> {
    const module = await NestTest.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MEDIA_SOURCE_INGRESS_PORT)
      .useValue(ingress)
      .overrideProvider(MEDIA_STORAGE_PORT)
      .useValue(adapter)
      .compile();
    const server = module.createNestApplication({ logger: false });
    configureApplication(server);
    await server.listen(0, '127.0.0.1');
    return server;
  }

  async function createTarget(bytes = VIDEO, kind: MediaFileKind = 'VIDEO'): Promise<FileTarget> {
    const created = await post(primary, owner, '/api/v1/courses')
      .send(mediaDraftBody(bytes, kind))
      .expect(201);
    const draft = {
      courseId: created.body.data.courseId,
      revisionId: created.body.data.currentInitialCandidateId,
    };
    return listPendingFile(draft, kind);
  }

  async function listPendingFile(draft: Draft, kind: MediaFileKind): Promise<FileTarget> {
    const listed = await request(primary.getHttpServer())
      .get(sourcePath(draft))
      .set('Cookie', owner.cookie)
      .expect(200)
      .expect('Cache-Control', 'no-store');
    const [file] = listed.body.data;
    expect(listed.body.data).toEqual([
      {
        stableLessonId: expect.any(String),
        kind,
        state: 'NOT_READY',
        operationLocator: expect.stringMatching(/^[A-Za-z0-9_-]{1,128}$/u),
      },
    ]);
    return {
      ...draft,
      stableLessonId: file.stableLessonId,
      operationLocator: file.operationLocator,
      kind,
    };
  }

  async function facts(target: FileTarget): Promise<OperationFacts> {
    const result: OperationFacts[] = await observer.query(
      'SELECT op.* FROM "' +
        plan.schemaName +
        '".media_file_operations op ' +
        'JOIN "' +
        plan.schemaName +
        '".media_source_associations assoc ON assoc.id = op.association_id ' +
        'WHERE assoc.course_id = $1 AND assoc.course_revision_id = $2 AND assoc.stable_lesson_id = $3',
      [target.courseId, target.revisionId, target.stableLessonId],
    );
    if (result.length !== 1) throw new Error('Expected one exact Media operation.');
    const [operation] = result;
    if (operation === undefined) throw new Error('Missing operation.');
    return operation;
  }

  async function expireOwnerLease(): Promise<void> {
    await observer.query(
      'UPDATE "' +
        plan.schemaName +
        '".media_owner_ingest_leases ' +
        "SET work_ends_at = now() - interval '31 seconds', " +
        "expires_at = now() - interval '1 second' WHERE owner_id = $1",
      [owner.userId],
    );
  }

  async function ownerLeases(lock = false): Promise<readonly OwnerLease[]> {
    return observer.query(
      'SELECT admission_token FROM "' +
        plan.schemaName +
        '".media_owner_ingest_leases WHERE owner_id = $1' +
        (lock ? ' FOR UPDATE' : ''),
      [owner.userId],
    );
  }

  function admissionCommand(target: FileTarget): MediaAdmitFileCommand {
    return {
      actorId: owner.userId,
      courseId: target.courseId,
      revisionId: target.revisionId,
      stableLessonId: target.stableLessonId,
      operationLocator: target.operationLocator,
      contentKind: 'VIDEO',
      byteLength: VIDEO.length,
    };
  }

  function holdAdmissionCommit(outcome: AdmissionCommitOutcome): AdmissionCommitBarrier {
    const appDataSource = primary.get(DataSource);
    const runner = appDataSource.createQueryRunner();
    const nextRunner = jest.spyOn(appDataSource, 'createQueryRunner').mockReturnValueOnce(runner);
    const commit = runner.commitTransaction.bind(runner);
    const release = runner.release.bind(runner);
    const reached = latch();
    const acknowledge = latch();
    const released = latch();
    jest.spyOn(runner, 'release').mockImplementationOnce(async () => {
      try {
        await release();
        if (outcome === 'release-error') throw new Error('Injected failure after driver release.');
      } finally {
        released.open();
      }
    });
    jest.spyOn(runner, 'commitTransaction').mockImplementationOnce(async () => {
      if (outcome !== 'rollback') await commit();
      reached.open();
      await acknowledge.reached;
      if (outcome === 'rollback') throw new Error('Injected failure before COMMIT.');
    });
    return {
      reached: reached.reached,
      finish: async (): Promise<void> => {
        acknowledge.open();
        nextRunner.mockRestore();
        await within(released.reached);
      },
    };
  }

  async function revisionState(target: Draft): Promise<CatalogRevisionState> {
    const schema = '"' + plan.schemaName + '"';
    const [state]: CatalogRevisionState[] = await observer.query(
      'SELECT r.lifecycle, c.current_initial_candidate_id FROM ' +
        schema +
        '.catalog_course_revisions r JOIN ' +
        schema +
        '.catalog_courses c ' +
        'ON c.id = r.course_id WHERE c.id = $1 AND r.id = $2',
      [target.courseId, target.revisionId],
    );
    if (state === undefined) throw new Error('Expected durable state for the exact revision.');
    return state;
  }

  async function blockedBackend(blockingPid: number, expectedRelation: string): Promise<number> {
    let backendPid = 0;
    await waitFor(async () => {
      const blocked: { readonly pid: number; readonly query: string }[] = await observer.query(
        'SELECT pid, query FROM pg_stat_activity WHERE datname = current_database() ' +
          'AND wait_event_type = $2 AND $1 = ANY(pg_blocking_pids(pid))',
        [blockingPid, 'Lock'],
      );
      const match = blocked.find((row) => row.query.includes(expectedRelation));
      if (match === undefined) return false;
      backendPid = match.pid;
      return true;
    });
    return backendPid;
  }

  async function raceFinalization(
    target: FileTarget,
    startCatalog: () => Test,
    order: CatalogRaceOrder,
  ): Promise<CatalogRaceResult> {
    const storageReached = latch();
    const finishStorage = latch();
    storage.afterGetAuthorization = async () => {
      storageReached.open();
      await within(finishStorage.reached);
    };
    const blocker = observer.createQueryRunner();
    const upload = put(primary, owner, target, VIDEO).then((response) => response);
    let catalog: Promise<Response> | undefined;
    try {
      await within(storageReached.reached);
      const beforeFinalization = await facts(target);
      expect(beforeFinalization).toMatchObject({
        state: 'PENDING',
        get_authorized: true,
        verified_at: null,
      });
      expect(storage.events).toEqual(['PUT', 'HEAD']);
      await blocker.connect();
      await blocker.startTransaction();
      const [holder]: { readonly pid: number }[] = await blocker.query(
        'SELECT pg_backend_pid() AS pid',
      );
      if (holder === undefined) throw new Error('Missing Course holder PID.');
      // The caller is waiting at storage. The real Course row must be immediately lockable.
      await blocker.query(
        'SELECT id FROM "' + plan.schemaName + '".catalog_courses WHERE id = $1 FOR UPDATE NOWAIT',
        [target.courseId],
      );

      if (order === 'finalizer-first') finishStorage.open();
      else catalog = startCatalog().then((response) => response);
      const courseWaiter = await blockedBackend(holder.pid, 'catalog_courses');

      if (order === 'finalizer-first') catalog = startCatalog().then((response) => response);
      else finishStorage.open();
      // Both workflows lock the same owner before Course. The second therefore queues
      // behind the first's User lock while the first waits on the explicitly held Course.
      const userWaiter = await blockedBackend(courseWaiter, 'identity_users');
      expect(new Set([holder.pid, courseWaiter, userWaiter]).size).toBe(3);
      expect(await facts(target)).toEqual(beforeFinalization);
      expect(await revisionState(target)).toEqual({
        lifecycle: 'DRAFT',
        current_initial_candidate_id: target.revisionId,
      });

      await blocker.commitTransaction();
      if (catalog === undefined) throw new Error('Missing contending Catalog request.');
      const [uploaded, catalogResponse] = await within(Promise.all([upload, catalog]));
      return { upload: uploaded, catalog: catalogResponse, beforeFinalization };
    } finally {
      finishStorage.open();
      if (blocker.isTransactionActive) await blocker.rollbackTransaction();
      if (!blocker.isReleased) await blocker.release();
      await Promise.allSettled([upload, catalog]);
    }
  }

  function expectPreservedStoredObject(before: OperationFacts): void {
    expect(storage.events).toEqual(['PUT', 'HEAD', 'GET']);
    expect(storage.objects.size).toBe(1);
    expect(storage.objects.get('protected/' + before.object_key_suffix)).toEqual({
      body: VIDEO,
      length: VIDEO.length,
      marker: before.storage_marker,
      sha256: VIDEO_SHA,
    });
  }

  it.each<CatalogRaceOrder>(['catalog-first', 'finalizer-first'])(
    'linearizes concurrent submit and finalization in %s order',
    async (order) => {
      const target = await createTarget();
      const memberships = await readMediaMemberships(observer, plan.schemaName, target.revisionId);
      const catalogApp = await mount(storage);
      secondary = catalogApp;
      const raced = await raceFinalization(
        target,
        () => post(catalogApp, owner, draftPath(target) + '/submit').send({}),
        order,
      );

      expectReady(raced.upload, target);
      expect(await facts(target)).toEqual({
        ...raced.beforeFinalization,
        state: 'READY',
        verified_at: expect.any(Date),
      });
      if (order === 'catalog-first') {
        expectProblem(raced.catalog, 409, 'MEDIA_SOURCE_NOT_READY');
        expect(await revisionState(target)).toEqual({
          lifecycle: 'DRAFT',
          current_initial_candidate_id: target.revisionId,
        });
      } else {
        expect(raced.catalog.status).toBe(200);
        expect(raced.catalog.body.data).toMatchObject({
          revisionId: target.revisionId,
          lifecycle: 'SUBMITTED',
        });
        expect(await revisionState(target)).toEqual({
          lifecycle: 'SUBMITTED',
          current_initial_candidate_id: target.revisionId,
        });
      }
      expect(await readMediaMemberships(observer, plan.schemaName, target.revisionId)).toEqual(
        memberships,
      );
      expectPreservedStoredObject(raced.beforeFinalization);
    },
  );

  it.each<CatalogRaceOrder>(['catalog-first', 'finalizer-first'])(
    'linearizes concurrent replacement and finalization in %s order',
    async (order) => {
      const original = await createTarget();
      const memberships = await readMediaMemberships(
        observer,
        plan.schemaName,
        original.revisionId,
      );
      const catalogApp = await mount(storage);
      secondary = catalogApp;
      const path =
        '/api/v1/courses/' +
        original.courseId +
        '/initial-candidates/' +
        original.revisionId +
        '/replace';
      const raced = await raceFinalization(
        original,
        () => post(catalogApp, owner, path).send(mediaDraftBody(VIDEO, 'VIDEO')),
        order,
      );

      expect(raced.catalog.status).toBe(201);
      expect(raced.catalog.body.data.courseId).toBe(original.courseId);
      const replacement = await listPendingFile(
        {
          courseId: original.courseId,
          revisionId: raced.catalog.body.data.currentInitialCandidateId,
        },
        'VIDEO',
      );
      expect(replacement.revisionId).not.toBe(original.revisionId);
      expect(replacement.stableLessonId).not.toBe(original.stableLessonId);
      expect(replacement.operationLocator).not.toBe(original.operationLocator);
      expect(await revisionState(original)).toEqual({
        lifecycle: 'SUPERSEDED',
        current_initial_candidate_id: replacement.revisionId,
      });
      expect(await revisionState(replacement)).toEqual({
        lifecycle: 'DRAFT',
        current_initial_candidate_id: replacement.revisionId,
      });
      const newOperation = await facts(replacement);
      expect(newOperation).toMatchObject({
        state: 'PENDING',
        put_count: 0,
        head_count: 0,
        receipt_accepted_at: null,
        verified_at: null,
      });
      expect(newOperation.object_key_suffix).not.toBe(raced.beforeFinalization.object_key_suffix);
      expect(newOperation.storage_marker).not.toBe(raced.beforeFinalization.storage_marker);
      expectProblem(
        await put(primary, owner, replacement, VIDEO).set(OPERATION, original.operationLocator),
        404,
      );
      expect(await facts(replacement)).toEqual(newOperation);

      if (order === 'catalog-first') {
        expectProblem(raced.upload, 409, 'MEDIA_SOURCE_DRAFT_CONFLICT');
        expect(await facts(original)).toEqual(raced.beforeFinalization);
      } else {
        expectReady(raced.upload, original);
        expect(await facts(original)).toEqual({
          ...raced.beforeFinalization,
          state: 'READY',
          verified_at: expect.any(Date),
        });
      }
      expect(await readMediaMemberships(observer, plan.schemaName, original.revisionId)).toEqual(
        memberships,
      );
      expectPreservedStoredObject(raced.beforeFinalization);
    },
  );

  it('commits the immutable receipt before storage and READY only after a complete GET', async () => {
    const target = await createTarget();
    storage.beforePut = async () => {
      await expect(facts(target)).resolves.toMatchObject({
        state: 'PENDING',
        put_count: 1,
        head_count: 0,
        receipt_kind: 'VIDEO',
        receipt_sha256: VIDEO_SHA,
        receipt_byte_length: VIDEO.length,
        receipt_accepted_at: expect.any(Date),
        fence: expect.any(String),
      });
    };
    const beforeGet = latch();
    const allowGet = latch();
    storage.afterGetAuthorization = async () => {
      beforeGet.open();
      await within(allowGet.reached);
    };

    const uploading = put(primary, owner, target, VIDEO).then((response) => response);
    try {
      await within(beforeGet.reached);
      expect(await facts(target)).toMatchObject({
        state: 'PENDING',
        get_authorized: true,
        verified_at: null,
      });
      await within(post(primary, owner, draftPath(target) + '/submit').send({})).then((response) =>
        expectProblem(response, 409, 'MEDIA_SOURCE_NOT_READY'),
      );
    } finally {
      allowGet.open();
      await uploading;
    }
    expectReady(await uploading, target);
    const committed = await facts(target);
    expect(committed).toMatchObject({
      state: 'READY',
      verified_at: expect.any(Date),
      put_count: 1,
      head_count: 1,
      admission_count: 1,
    });
    expect(storage.events).toEqual(['PUT', 'HEAD', 'GET']);
    expect(storage.puts[0]).toEqual({
      key: 'protected/' + committed.object_key_suffix,
      marker: committed.storage_marker,
      byteLength: VIDEO.length,
      sha256: VIDEO_SHA,
    });

    const changedBytes = Buffer.from(VIDEO);
    changedBytes.writeUInt8(
      changedBytes.readUInt8(changedBytes.length - 1) ^ 1,
      changedBytes.length - 1,
    );
    expectProblem(await put(primary, owner, target, changedBytes), 400);
    expectProblem(await put(primary, owner, target, VIDEO.subarray(0, VIDEO.length - 1)), 400);
    expectProblem(await put(primary, owner, target, VIDEO).set('Content-Encoding', 'gzip'), 415);
    expectReady(await put(primary, owner, target, VIDEO), target);
    expect(ingress.validations).toBe(3);
    expect(storage.events).toEqual(['PUT', 'HEAD', 'GET']);
    expect(await facts(target)).toEqual({ ...committed, admission_count: 3 });

    await request(primary.getHttpServer())
      .get(sourcePath(target))
      .set('Cookie', owner.cookie)
      .expect(200)
      .expect('Cache-Control', 'no-store')
      .expect(({ body }) => {
        expect(body.data).toEqual([
          {
            stableLessonId: target.stableLessonId,
            kind: 'VIDEO',
            state: 'READY',
            operationLocator: target.operationLocator,
          },
        ]);
      });
    await post(primary, owner, draftPath(target) + '/submit')
      .send({})
      .expect(200);
    const conflict = await put(primary, owner, target, VIDEO);
    expectProblem(conflict, 409, 'MEDIA_SOURCE_DRAFT_CONFLICT');
    expect(conflict.headers['retry-after']).toBeUndefined();
    expect(storage.events).toEqual(['PUT', 'HEAD', 'GET']);
  });

  it.each([
    ['ordinary video', ORDINARY_VIDEO],
    ['self-contained fragmented video', FRAGMENTED_VIDEO],
  ])('accepts MP4 with linked samples: %s', async (_label, bytes) => {
    const target = await createTarget(bytes);

    expectReady(await put(primary, owner, target, bytes), target);
    expect(await facts(target)).toMatchObject({
      state: 'READY',
      receipt_kind: 'VIDEO',
      receipt_sha256: sha256(bytes),
      receipt_byte_length: bytes.length,
      verified_at: expect.any(Date),
    });
    expect(storage.events).toEqual(['PUT', 'HEAD', 'GET']);
  });

  it('rejects MP4 with an inconsistent timing sample count before any storage or READY effect', async () => {
    const bytes = Buffer.from(ORDINARY_VIDEO);
    const timingType = bytes.indexOf('stts');
    expect(timingType).toBeGreaterThanOrEqual(4);
    expect(bytes.readUInt32BE(timingType - 4)).toBe(24);
    expect(bytes.readUInt32BE(timingType + 8)).toBe(1);
    expect(bytes.readUInt32BE(timingType + 12)).toBe(1);
    bytes.writeUInt32BE(2, timingType + 12);
    const target = await createTarget(bytes);
    const original = await facts(target);
    const response = await put(primary, owner, target, bytes);

    expect(ingress.validations).toBe(1);
    expect({
      status: response.status,
      events: storage.events,
      operation: await facts(target),
    }).toEqual({
      status: 400,
      events: [],
      operation: { ...original, admission_count: original.admission_count + 1 },
    });
    expect(original).toMatchObject({ state: 'PENDING', receipt_kind: null, verified_at: null });
    expect(storage.objects.size).toBe(0);
    expectProblem(response, 400, 'REQUEST_INVALID');
  });

  it('rejects MP4 with audio samples but no video samples even when the declaration matches', async () => {
    const target = await createTarget(EMPTY_VIDEO_WITH_AUDIO);
    const response = await put(primary, owner, target, EMPTY_VIDEO_WITH_AUDIO);

    expect(ingress.validations).toBe(1);
    expect({
      status: response.status,
      events: storage.events,
      operation: await facts(target),
    }).toEqual({
      status: 400,
      events: [],
      operation: expect.objectContaining({
        state: 'PENDING',
        receipt_kind: null,
        receipt_byte_length: null,
        receipt_sha256: null,
        receipt_marker: null,
        receipt_accepted_at: null,
        fence: null,
        put_count: 0,
        head_count: 0,
        get_authorized: false,
        verified_at: null,
      }),
    });
    expectProblem(response, 400, 'REQUEST_INVALID');
    expect(response.body.detail).toBe('The request is invalid.');
  });

  it('rejects missing auth/CSRF, foreign/forged scope, raw framing, bad MP4 and unavailable storage', async () => {
    const target = await createTarget();
    const original = await facts(target);
    const otherOwner = await instructor(primary, observer, plan.schemaName);
    const otherTarget = await createTarget();
    const anonymousGet = await request(primary.getHttpServer()).get(sourcePath(target));
    expectProblem(anonymousGet, 401);
    expectProblem(
      await request(primary.getHttpServer())
        .get(sourcePath(target))
        .set('Cookie', otherOwner.cookie),
      404,
    );
    expectProblem(await put(primary, owner, target, VIDEO).unset('Cookie'), 401);
    expectProblem(await put(primary, owner, target, VIDEO).unset('X-CSRF-Token'), 403);
    expectProblem(await put(primary, otherOwner, target, VIDEO), 404);
    expectProblem(await put(primary, owner, target, VIDEO).set(OPERATION, 'forged-marker'), 404);
    expectProblem(
      await put(primary, owner, target, VIDEO).set(OPERATION, otherTarget.operationLocator),
      404,
    );
    expectProblem(await put(primary, owner, target, VIDEO).unset(OPERATION), 400);
    expect(
      await wireStatus(
        await primary.getUrl(),
        owner,
        target,
        { 'Content-Type': 'application/json', 'Content-Length': '2' },
        Buffer.from('{ '),
      ),
    ).toBe(415);
    expect(
      await wireStatus(await primary.getUrl(), owner, target, { 'Transfer-Encoding': 'chunked' }),
    ).toBe(415);
    expect(await wireStatus(await primary.getUrl(), owner, target, {})).toBe(400);
    expect(
      await wireStatus(await primary.getUrl(), owner, target, {
        'Content-Length': String(256 * 1024 * 1024 + 1),
      }),
    ).toBe(413);
    expect(ingress.reservations).toBe(0);
    expect(await facts(target)).toEqual(original);

    const invalidMp4 = Buffer.concat([VIDEO, Buffer.from('tail')]);
    const mislabeled = await createTarget(invalidMp4);
    expect(await validMp4(VIDEO, new AbortController().signal)).toBe(true);
    expect(await validMp4(invalidMp4, new AbortController().signal)).toBe(false);
    expectProblem(await put(primary, owner, mislabeled, invalidMp4), 400);
    expect(await facts(mislabeled)).toMatchObject({
      state: 'PENDING',
      admission_count: 1,
      put_count: 0,
      receipt_accepted_at: null,
      fence: null,
    });

    noStorage = await mount(null);
    const unavailable = await put(noStorage, owner, target, VIDEO);
    expectProblem(unavailable, 503, 'MEDIA_SOURCE_UNAVAILABLE');
    expect(unavailable.headers['retry-after']).toBe('30');
    expect(ingress.reservations).toBe(1);
    expect(storage.events).toEqual([]);
  });

  it('requires fresh validated bytes before HEAD-positive recovery after an uncertain PUT', async () => {
    const target = await createTarget();
    storage.losePutAcknowledgment = true;
    storage.headUnavailable = true;
    expectProblem(await put(primary, owner, target, VIDEO), 503, 'MEDIA_SOURCE_UNAVAILABLE');
    const pending = await facts(target);
    expect(pending).toMatchObject({
      state: 'PENDING',
      put_count: 1,
      head_count: 1,
      receipt_sha256: VIDEO_SHA,
      verified_at: null,
    });
    expect(storage.events).toEqual(['PUT', 'HEAD']);
    expect(storage.objects.size).toBe(1);

    secondary = await mount(storage);
    storage.headUnavailable = false;
    expectProblem(await put(secondary, owner, target, Buffer.alloc(VIDEO.length)), 400);
    expectProblem(await put(secondary, owner, target, VIDEO.subarray(0, VIDEO.length - 1)), 400);
    expect(storage.events).toEqual(['PUT', 'HEAD']);
    expect(await facts(target)).toEqual({ ...pending, admission_count: 2 });
    expectReady(await put(secondary, owner, target, VIDEO), target);
    expect(storage.events).toEqual(['PUT', 'HEAD', 'HEAD', 'GET']);
    expect(await facts(target)).toMatchObject({
      state: 'READY',
      put_count: 1,
      head_count: 2,
      admission_count: 3,
      fence: expect.not.stringMatching(pending.fence ?? '^$'),
      receipt_accepted_at: pending.receipt_accepted_at,
      receipt_marker: pending.receipt_marker,
    });
  });

  it('rolls back a deferred receipt commit failure before any provider call', async () => {
    const target = await createTarget();
    const pending = await facts(target);
    const schema = '"' + plan.schemaName + '"';
    await observer.query(
      'CREATE FUNCTION ' +
        schema +
        '.refuse_test_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ ' +
        "BEGIN RAISE EXCEPTION 'test-only deferred receipt refusal'; END; $$",
    );
    try {
      await observer.query(
        'CREATE CONSTRAINT TRIGGER refuse_test_receipt AFTER UPDATE ON ' +
          schema +
          '.media_file_operations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW ' +
          'WHEN (OLD.put_count = 0 AND NEW.put_count = 1) ' +
          'EXECUTE FUNCTION ' +
          schema +
          '.refuse_test_receipt()',
      );
      expectProblem(await put(primary, owner, target, VIDEO), 503, 'MEDIA_SOURCE_UNAVAILABLE');
      expect(ingress.validations).toBe(1);
      expect(storage.events).toEqual([]);
      expect(await facts(target)).toEqual({ ...pending, admission_count: 1 });
    } finally {
      await observer.query('DROP FUNCTION ' + schema + '.refuse_test_receipt() CASCADE');
    }

    expectReady(await put(primary, owner, target, VIDEO), target);
    expect(storage.events).toEqual(['PUT', 'HEAD', 'GET']);
  });

  it('does not persist READY when equal-length GET bytes disagree with a matching HEAD', async () => {
    const target = await createTarget();
    storage.getHashMismatch = true;
    expectProblem(await put(primary, owner, target, VIDEO), 409, 'MEDIA_SOURCE_DRAFT_CONFLICT');
    const failed = await facts(target);
    expect(failed).toMatchObject({
      state: 'FAILED',
      put_count: 1,
      head_count: 1,
      get_authorized: true,
      verified_at: null,
    });
    expect(storage.events).toEqual(['PUT', 'HEAD', 'GET']);
    expectProblem(await put(primary, owner, target, VIDEO), 409, 'MEDIA_SOURCE_DRAFT_CONFLICT');
    expect(await facts(target)).toEqual(failed);
    expect(storage.events).toEqual(['PUT', 'HEAD', 'GET']);
  });

  it('preserves the six admission, three PUT and six HEAD budgets across instances', async () => {
    const target = await createTarget();
    storage.dropPutBeforeAcceptance = true;
    secondary = await mount(storage);
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      const server = attempt % 2 === 0 ? secondary : primary;
      expectProblem(await put(server, owner, target, VIDEO), 503, 'MEDIA_SOURCE_UNAVAILABLE');
      expect((await facts(target)).admission_count).toBe(attempt);
    }
    const exhausted = await facts(target);
    expect(exhausted).toMatchObject({
      state: 'PENDING',
      admission_count: 6,
      put_count: 3,
      head_count: 6,
      get_authorized: false,
      verified_at: null,
    });
    expect(storage.events).toEqual([
      'PUT',
      'HEAD',
      'HEAD',
      'PUT',
      'HEAD',
      'HEAD',
      'PUT',
      'HEAD',
      'HEAD',
    ]);
    expect(storage.objects.size).toBe(0);
    expectProblem(await put(secondary, owner, target, VIDEO), 503, 'MEDIA_SOURCE_UNAVAILABLE');
    expect(ingress.validations).toBe(6);
    expect(await facts(target)).toEqual(exhausted);
    expect(storage.events).toHaveLength(9);
  });

  it.each(['older', 'current'])(
    'allows the %s conditional PUT to win after HEAD 404, with only the current fence finalizing',
    async (winner) => {
      const target = await createTarget();
      const olderAtStorage = latch();
      const acceptOlder = latch();
      const currentAtStorage = latch();
      const acceptCurrent = latch();
      secondary = await mount(storage);
      storage.beforePut = async () => {
        if (storage.puts.length === 1) {
          olderAtStorage.open();
          await within(acceptOlder.reached);
        } else {
          currentAtStorage.open();
          await within(acceptCurrent.reached);
        }
      };
      const oldUpload = put(primary, owner, target, VIDEO).then((response) => response);
      let currentUpload: Promise<Response> | undefined;
      try {
        await within(olderAtStorage.reached);
        const original = await facts(target);
        expect(original).toMatchObject({ state: 'PENDING', put_count: 1, head_count: 0 });
        const busy = await put(secondary, owner, target, VIDEO);
        expectProblem(busy, 409, 'MEDIA_SOURCE_BUSY');
        expect(busy.headers['retry-after']).toBe('30');
        expect(storage.events).toEqual(['PUT']);

        // Advance only the private test lease beyond expiry while the older PUT is in flight.
        await expireOwnerLease();
        currentUpload = put(secondary, owner, target, VIDEO).then((response) => response);
        await within(currentAtStorage.reached);
        expect(storage.events).toEqual(['PUT', 'HEAD', 'PUT']);
        expect(storage.objects.size).toBe(0);
        expect(storage.puts).toHaveLength(2);
        expect(storage.puts[0]).toEqual(storage.puts[1]);
        const resend = await facts(target);
        expect(resend).toMatchObject({ state: 'PENDING', put_count: 2, head_count: 1 });
        expect(resend.fence).not.toBe(original.fence);
        expect(resend.receipt_accepted_at).toEqual(original.receipt_accepted_at);

        const order =
          winner === 'older' ? [acceptOlder, acceptCurrent] : [acceptCurrent, acceptOlder];
        order[0]?.open();
        if (winner === 'older') {
          expectProblem(await within(oldUpload), 503, 'MEDIA_SOURCE_UNAVAILABLE');
          expect(await facts(target)).toEqual(resend);
          expect(storage.objects.size).toBe(1);
        } else {
          expectReady(await within(currentUpload), target);
          expect((await facts(target)).state).toBe('READY');
        }
        order[1]?.open();
        expectReady(await within(currentUpload), target);
        expectProblem(await within(oldUpload), 503, 'MEDIA_SOURCE_UNAVAILABLE');
        expect(storage.events).toEqual(['PUT', 'HEAD', 'PUT', 'HEAD', 'GET']);
        expect(storage.objects.size).toBe(1);
        expect(await facts(target)).toMatchObject({
          state: 'READY',
          put_count: 2,
          head_count: 2,
          admission_count: 2,
          fence: resend.fence,
          receipt_marker: original.receipt_marker,
        });
      } finally {
        acceptOlder.open();
        acceptCurrent.open();
        await Promise.allSettled([oldUpload, currentUpload]);
      }
    },
  );

  it('stops the foreground before GET when the PostgreSQL operation deadline elapses', async () => {
    const schema = '"' + plan.schemaName + '"';
    await observer.query(
      'CREATE FUNCTION ' +
        schema +
        '.test_aged_operation() RETURNS trigger LANGUAGE plpgsql AS $$ ' +
        "BEGIN NEW.created_at := clock_timestamp() - interval '23 hours 59 minutes 55 seconds'; " +
        'RETURN NEW; END; $$',
    );
    const target = await (async (): Promise<FileTarget> => {
      try {
        await observer.query(
          'CREATE TRIGGER test_aged_operation BEFORE INSERT ON ' +
            schema +
            '.media_file_operations ' +
            'FOR EACH ROW EXECUTE FUNCTION ' +
            schema +
            '.test_aged_operation()',
        );
        return await createTarget();
      } finally {
        await observer.query('DROP FUNCTION ' + schema + '.test_aged_operation() CASCADE');
      }
    })();
    const afterAuthorization = latch();
    storage.afterGetAuthorization = async (signal) => {
      afterAuthorization.open();
      if (signal.aborted) throw new Error('Expected GET authorization ahead of the deadline.');
      await within(
        new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve())),
      );
    };
    const pending = put(primary, owner, target, VIDEO).then((response) => response);
    await within(afterAuthorization.reached);
    expect(await facts(target)).toMatchObject({ state: 'PENDING', get_authorized: true });
    expectProblem(await within(pending), 503, 'MEDIA_SOURCE_UNAVAILABLE');
    expect(storage.events).toEqual(['PUT', 'HEAD']);
    expect(await facts(target)).toMatchObject({ state: 'PENDING', verified_at: null });
    // The local monotonic deadline is conservative. Use PostgreSQL's deadline as the retry oracle.
    await within(
      waitFor(async () => {
        const rows: { readonly expired: boolean }[] = await observer.query(
          'SELECT clock_timestamp() >= created_at + ' +
            "interval '24 hours' AS expired FROM " +
            schema +
            '.media_file_operations WHERE locator = $1',
          [target.operationLocator],
        );
        return rows[0]?.expired === true;
      }),
    );
    const expired = await facts(target);
    await expireOwnerLease();
    expectProblem(await put(primary, owner, target, VIDEO), 503, 'MEDIA_SOURCE_UNAVAILABLE');
    expect(await facts(target)).toEqual(expired);
    expect(storage.events).toEqual(['PUT', 'HEAD']);
  });

  it.each(['commit', 'release-error'] as const)(
    'removes a committed admission when the upload is cancelled before commit acknowledgement (%s)',
    async (outcome) => {
      const target = await createTarget();
      const pending = await facts(target);
      const barrier = holdAdmissionCommit(outcome);
      const controller = new AbortController();
      const upload = primary
        .get(MediaIngestService)
        .upload(admissionCommand(target), Readable.from([VIDEO]), controller.signal);
      const debited = { ...pending, admission_count: pending.admission_count + 1 };
      try {
        await within(barrier.reached);
        expect(await ownerLeases()).toEqual([{ admission_token: expect.any(String) }]);
        expect(await facts(target)).toEqual(debited);
        controller.abort();
        await expect(within(upload, 2000)).resolves.toEqual({
          kind: 'refused',
          reason: 'UNAVAILABLE',
        });
        expect(ingress.reservations).toBe(0);
        expect(storage.events).toEqual([]);
      } finally {
        controller.abort();
        await barrier.finish();
        await within(upload);
      }

      await expect(
        waitFor(async () => (await ownerLeases()).length === 0),
      ).resolves.toBeUndefined();
      expect(await facts(target)).toEqual(debited);
      expect(ingress.reservations).toBe(0);
      expect(storage.events).toEqual([]);
    },
  );

  it('preserves the admission budget when the cancelled admission rolls back before commit', async () => {
    const target = await createTarget();
    const pending = await facts(target);
    const barrier = holdAdmissionCommit('rollback');
    const controller = new AbortController();
    const upload = primary
      .get(MediaIngestService)
      .upload(admissionCommand(target), Readable.from([VIDEO]), controller.signal);
    try {
      await within(barrier.reached);
      expect(await ownerLeases()).toEqual([]);
      expect(await facts(target)).toEqual(pending);
      controller.abort();
      await expect(within(upload, 2000)).resolves.toEqual({
        kind: 'refused',
        reason: 'UNAVAILABLE',
      });
    } finally {
      controller.abort();
      await barrier.finish();
      await within(upload);
    }
    expect(await ownerLeases()).toEqual([]);
    expect(await facts(target)).toEqual(pending);
    expect(ingress.reservations).toBe(0);
    expect(storage.events).toEqual([]);
    expectReady(await put(primary, owner, target, VIDEO), target);
  });

  it('releases a successful admission delivered after the upload ingress deadline', async () => {
    const target = await createTarget();
    const pending = await facts(target);
    const persistence = primary.get<MediaIngestPersistencePort>(MEDIA_INGEST_PERSISTENCE_PORT);
    const admit = persistence.admit.bind(persistence);
    const admitted = latch();
    const deliver = latch();
    const delivered = latch();
    const admissionSpy = jest
      .spyOn(persistence, 'admit')
      .mockImplementationOnce(async (...args) => {
        const result = await admit(...args);
        if (result.kind !== 'ok') throw new Error('The real admission was refused.');
        admitted.open();
        await deliver.reached;
        delivered.open();
        return result;
      });
    const ingressDeadline = new AbortController();
    const disconnected = new AbortController();
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    // Advance the ingress timer alone once the real persistence call has committed and fulfilled.
    const timeout = jest
      .spyOn(AbortSignal, 'timeout')
      .mockImplementationOnce(nativeTimeout)
      .mockReturnValueOnce(ingressDeadline.signal);
    const upload = primary
      .get(MediaIngestService)
      .upload(admissionCommand(target), Readable.from([VIDEO]), disconnected.signal);
    const timerCalls = timeout.mock.calls.length;
    timeout.mockRestore();
    const debited = { ...pending, admission_count: pending.admission_count + 1 };
    try {
      expect(timerCalls).toBe(2);
      await within(admitted.reached);
      expect(await ownerLeases()).toEqual([{ admission_token: expect.any(String) }]);
      expect(await facts(target)).toEqual(debited);
      ingressDeadline.abort();
      await expect(within(upload, 2000)).resolves.toEqual({
        kind: 'refused',
        reason: 'UNAVAILABLE',
      });
      expect(disconnected.signal.aborted).toBe(false);
    } finally {
      ingressDeadline.abort();
      deliver.open();
      admissionSpy.mockRestore();
      await within(upload);
      await within(delivered.reached);
    }
    await expect(waitFor(async () => (await ownerLeases()).length === 0)).resolves.toBeUndefined();
    expect(await facts(target)).toEqual(debited);
    expect(ingress.reservations).toBe(0);
    expect(storage.events).toEqual([]);
  });

  it('preserves the next owner lease when the cancelled admission is acknowledged late', async () => {
    const target = await createTarget();
    const pending = await facts(target);
    const persistence = primary.get<MediaIngestPersistencePort>(MEDIA_INGEST_PERSISTENCE_PORT);
    const barrier = holdAdmissionCommit('commit');
    const controller = new AbortController();
    const upload = primary
      .get(MediaIngestService)
      .upload(admissionCommand(target), Readable.from([VIDEO]), controller.signal);
    const repository = TypeOrmMediaOwnerIngestLeaseRepository.prototype;
    const realRelease = repository.release;
    const releaseCompleted = latch();
    const releaseSpy = jest.spyOn(repository, 'release').mockImplementation(async function (
      this: TypeOrmMediaOwnerIngestLeaseRepository,
      ownerId,
      token,
    ) {
      await realRelease.call(this, ownerId, token);
      releaseCompleted.open();
    });
    try {
      try {
        await within(barrier.reached);
        const [oldLease] = await ownerLeases();
        if (oldLease === undefined) throw new Error('The original lease did not commit.');
        controller.abort();
        await expect(within(upload, 2000)).resolves.toEqual({
          kind: 'refused',
          reason: 'UNAVAILABLE',
        });
        await expireOwnerLease();
        const deadline = { signal: AbortSignal.timeout(5000), remainingMs: () => 5000 };
        const replacement = await persistence.admit(admissionCommand(target), deadline);
        if (replacement.kind !== 'ok') throw new Error('The replacement admission was refused.');
        expect(replacement.value.admissionToken).not.toBe(oldLease.admission_token);
        await barrier.finish();
        await within(releaseCompleted.reached);
        expect(releaseSpy).toHaveBeenCalledWith(owner.userId, oldLease.admission_token);
        // A wrong owner-only DELETE would hold the replacement row until its transaction ends.
        expect(await ownerLeases(true)).toEqual([
          { admission_token: replacement.value.admissionToken },
        ]);
        expect(await facts(target)).toEqual({
          ...pending,
          admission_count: pending.admission_count + 2,
        });
        expect(ingress.reservations).toBe(0);
        expect(storage.events).toEqual([]);
      } finally {
        controller.abort();
        await barrier.finish();
        await within(upload);
      }
    } finally {
      releaseSpy.mockRestore();
    }
  });

  it('releases the exact owner lease when PostgreSQL checkout arrives after upload cleanup returns', async () => {
    const target = await createTarget();
    const retryTarget = await createTarget();
    const persistence = primary.get<MediaIngestPersistencePort>(MEDIA_INGEST_PERSISTENCE_PORT);
    const source = primary.get(DataSource);
    const runner = source.createQueryRunner();
    const checkoutRequested = latch();
    const allowCheckout = latch();
    const runnerReleased = latch();
    const connect = runner.connect.bind(runner);
    const releaseRunner = runner.release.bind(runner);
    const releaseAdmission = persistence.release.bind(persistence);
    const createRunner = jest.spyOn(source, 'createQueryRunner');
    const checkout = jest.spyOn(runner, 'connect').mockImplementationOnce(async () => {
      checkoutRequested.open();
      await allowCheckout.reached;
      return connect();
    });
    const retire = jest.spyOn(runner, 'release').mockImplementationOnce(async () => {
      try {
        await releaseRunner();
      } finally {
        runnerReleased.open();
      }
    });
    const cleanupSpy = jest.spyOn(persistence, 'release').mockImplementationOnce((admission) => {
      createRunner.mockClear().mockReturnValueOnce(runner);
      return releaseAdmission(admission);
    });
    const upload = put(primary, owner, target, VIDEO).then((response) => response);
    try {
      try {
        await within(checkoutRequested.reached);
        const [admission] = cleanupSpy.mock.calls[0] ?? [];
        if (admission === undefined) throw new Error('Expected the initial upload admission.');
        const activeLeases: OwnerLease[] = await observer.query(
          'SELECT admission_token FROM "' +
            plan.schemaName +
            '".media_owner_ingest_leases WHERE owner_id = $1 AND expires_at > clock_timestamp()',
          [owner.userId],
        );
        expect(activeLeases).toEqual([{ admission_token: admission.admissionToken }]);
        expectReady(await within(upload, 7000), target);
        expect(createRunner).toHaveBeenCalledTimes(1);
        expect(retire).not.toHaveBeenCalled();
      } finally {
        allowCheckout.open();
      }
      await within(runnerReleased.reached);
      expect(runner.isReleased).toBe(true);
      expect(await ownerLeases()).toEqual([]);

      const deadline = { signal: AbortSignal.timeout(5000), remainingMs: () => 5000 };
      const retry = await persistence.admit(admissionCommand(retryTarget), deadline);
      if (retry.kind !== 'ok') throw new Error('The next same-owner admission was refused.');
      const [oldAdmission] = cleanupSpy.mock.calls[0] ?? [];
      if (oldAdmission === undefined) throw new Error('Expected the initial upload admission.');
      expect(retry.value.admissionToken).not.toBe(oldAdmission.admissionToken);
      await releaseAdmission(oldAdmission);
      expect(await ownerLeases()).toEqual([{ admission_token: retry.value.admissionToken }]);
    } finally {
      try {
        await within(upload);
        if (checkout.mock.calls.length > 0) await within(runnerReleased.reached);
      } finally {
        cleanupSpy.mockRestore();
        createRunner.mockRestore();
      }
    }
  });
  it('limits a PostgreSQL Course lock wait without leaving a durable late admission', async () => {
    const target = await createTarget();
    const pending = await facts(target);
    const persistence = primary.get<MediaIngestPersistencePort>(MEDIA_INGEST_PERSISTENCE_PORT);
    const blocker = observer.createQueryRunner();
    await blocker.connect();
    await blocker.startTransaction();
    try {
      const [holder]: { readonly pid: number }[] = await blocker.query(
        'SELECT pg_backend_pid() AS pid',
      );
      if (holder === undefined) throw new Error('Missing PostgreSQL lock holder PID.');
      await blocker.query(
        'SELECT id FROM "' + plan.schemaName + '".catalog_courses WHERE id = $1 FOR UPDATE',
        [target.courseId],
      );
      const controller = new AbortController();
      const stopAt = performance.now() + 2000;
      const admission = persistence.admit(
        {
          actorId: owner.userId,
          courseId: target.courseId,
          revisionId: target.revisionId,
          stableLessonId: target.stableLessonId,
          operationLocator: target.operationLocator,
          contentKind: 'VIDEO',
          byteLength: VIDEO.length,
        },
        {
          signal: controller.signal,
          remainingMs: () => Math.max(0, Math.floor(stopAt - performance.now())),
        },
      );
      const outcome = admission.catch(() => ({ kind: 'database-terminated' }));
      let waiterPid: number | undefined;
      try {
        await waitFor(async () => {
          const blocked: { readonly pid: number }[] = await observer.query(
            'SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
            [holder.pid],
          );
          waiterPid = blocked[0]?.pid;
          return waiterPid !== undefined && waiterPid !== holder.pid;
        });
        controller.abort();
        const result = await within(outcome, 3500);
        expect(result.kind).not.toBe('ok');
        // The request-facing rejection alone cannot prove the database stopped waiting.
        // Keep the original blocker held until the separately observed contender exits its transaction.
        await waitFor(async () => {
          const active = await observer.query(
            'SELECT pid FROM pg_stat_activity WHERE pid = $1 AND xact_start IS NOT NULL',
            [waiterPid],
          );
          return active.length === 0;
        });
        expect(await facts(target)).toEqual(pending);
        const leases = await observer.query(
          'SELECT owner_id FROM "' +
            plan.schemaName +
            '".media_owner_ingest_leases WHERE owner_id = $1',
          [owner.userId],
        );
        expect(leases).toEqual([]);
        expect(storage.events).toEqual([]);
      } finally {
        controller.abort();
        await blocker.rollbackTransaction();
        await within(outcome);
      }
    } finally {
      if (blocker.isTransactionActive) await blocker.rollbackTransaction();
      await blocker.release();
    }
    expect(await facts(target)).toEqual(pending);
    expectReady(await put(primary, owner, target, VIDEO), target);
  });

  it('fails closed before storage when the mounted runtime has no PDF validator', async () => {
    const bytes = Buffer.from('%PDF-1.7\n%%EOF\n');
    const target = await createTarget(bytes, 'PDF');
    const moduleBuilder = NestTest.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MEDIA_STORAGE_PORT)
      .useValue(storage);
    const previousProfile = process.env.MEDIA_LOCAL_PROFILE;
    // Nest selects the real ingress while compiling the module.
    delete process.env.MEDIA_LOCAL_PROFILE;
    try {
      const module = await moduleBuilder.compile();
      secondary = module.createNestApplication({ logger: false });
    } finally {
      if (previousProfile === undefined) delete process.env.MEDIA_LOCAL_PROFILE;
      else process.env.MEDIA_LOCAL_PROFILE = previousProfile;
    }
    configureApplication(secondary);
    await secondary.init();
    expectProblem(await put(secondary, owner, target, bytes), 503, 'MEDIA_SOURCE_UNAVAILABLE');
    expect(storage.events).toEqual([]);
    expect(await facts(target)).toMatchObject({
      state: 'PENDING',
      put_count: 0,
      head_count: 0,
      receipt_accepted_at: null,
      fence: null,
    });
  });
});

interface MediaDraftBody {
  readonly title: string;
  readonly description: null;
  readonly price: { readonly amount: number; readonly currency: string };
  readonly lessons: readonly MediaDraftLesson[];
}

interface MediaDraftLesson {
  readonly title: string;
  readonly order: number;
  readonly mediaSource: {
    readonly kind: 'NEW_FILE';
    readonly contentKind: MediaFileKind;
    readonly expectedByteLength: number;
    readonly expectedSha256: string;
  };
}

function mediaDraftBody(bytes: Buffer, kind: MediaFileKind): MediaDraftBody {
  return {
    title: 'Immutable Media course',
    description: null,
    price: { amount: 0, currency: 'USD' },
    lessons: [
      {
        title: 'Media lesson',
        order: 0,
        mediaSource: {
          kind: 'NEW_FILE',
          contentKind: kind,
          expectedByteLength: bytes.length,
          expectedSha256: sha256(bytes),
        },
      },
    ],
  };
}

function draftPath(draft: Draft): string {
  return '/api/v1/courses/' + draft.courseId + '/revisions/' + draft.revisionId;
}

function sourcePath(draft: Draft): string {
  return draftPath(draft) + '/media-sources';
}

function contentPath(target: FileTarget): string {
  return sourcePath(target) + '/' + target.stableLessonId + '/content';
}

function put(server: INestApplication, actor: Actor, target: FileTarget, bytes: Buffer): Test {
  return request(server.getHttpServer())
    .put(contentPath(target))
    .set('Origin', ORIGIN)
    .set('Cookie', actor.cookie)
    .set('X-CSRF-Token', actor.csrf)
    .set(OPERATION, target.operationLocator)
    .set('Content-Type', target.kind === 'PDF' ? 'application/pdf' : 'video/mp4')
    .set('Content-Length', String(bytes.length))
    .send(bytes);
}

function post(server: INestApplication, actor: Actor, path: string): Test {
  return request(server.getHttpServer())
    .post(path)
    .set('Origin', ORIGIN)
    .set('Cookie', actor.cookie)
    .set('X-CSRF-Token', actor.csrf);
}

function expectReady(response: Response, target: FileTarget): void {
  expect(response.status).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.body).toEqual({
    data: { stableLessonId: target.stableLessonId, kind: 'VIDEO', state: 'READY' },
  });
}

function expectProblem(response: Response, status: number, code?: string): void {
  expect(response.status).toBe(status);
  expect(response.headers['content-type']).toContain('application/problem+json');
  expect(response.body.status).toBe(status);
  if (code !== undefined) expect(response.body.code).toBe(code);
}

function wireStatus(
  url: string,
  actor: Actor,
  target: FileTarget,
  headers: Record<string, string>,
  body?: Buffer,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      url + contentPath(target),
      {
        method: 'PUT',
        headers: {
          Origin: ORIGIN,
          Cookie: actor.cookie,
          'X-CSRF-Token': actor.csrf,
          [OPERATION]: target.operationLocator,
          'Content-Type': 'video/mp4',
          ...headers,
        },
      },
      (incoming) => {
        incoming.resume();
        resolve(incoming.statusCode ?? 0);
      },
    );
    outgoing.setTimeout(5_000, () => outgoing.destroy(new Error('Test upload did not respond.')));
    outgoing.on('error', reject);
    // Explicitly prevent Node from adding a default chunked representation to the length-free case.
    outgoing.useChunkedEncodingByDefault = false;
    outgoing.flushHeaders();
    outgoing.end(body);
  });
}

async function instructor(
  server: INestApplication,
  db: DataSource,
  schema: string,
): Promise<Actor> {
  const email = 'media-' + randomBytes(8).toString('hex') + '@example.test';
  const register = await csrfSession(server);
  await post(server, { ...register, userId: '' }, '/api/v1/auth/register')
    .send({ email, password: PASSWORD })
    .expect(201);
  const loginBootstrap = await csrfSession(server);
  const login = await post(server, { ...loginBootstrap, userId: '' }, '/api/v1/auth/login')
    .send({ email, password: PASSWORD })
    .expect(200);
  const cookie = readCookie(login);
  const rows: { readonly id: string }[] = await db.query(
    'SELECT id FROM "' + schema + '".identity_users WHERE normalized_email = $1',
    [email],
  );
  const userId = rows[0]?.id;
  if (userId === undefined) throw new Error('Expected registered owner.');
  await db.query(
    'INSERT INTO "' +
      schema +
      '".identity_access_capabilities (user_id, capability, active) ' +
      "VALUES ($1, 'instructor', true)",
    [userId],
  );
  return { ...(await csrfSession(server, cookie)), userId };
}

async function csrfSession(
  server: INestApplication,
  cookie?: string,
): Promise<{ cookie: string; csrf: string }> {
  const bootstrap = request(server.getHttpServer()).get('/api/v1/auth/csrf');
  if (cookie !== undefined) bootstrap.set('Cookie', cookie);
  const response = await bootstrap.expect(200);
  const csrf = response.body.data.csrfToken;
  if (typeof csrf !== 'string') throw new Error('Expected CSRF token.');
  return { cookie: cookie ?? readCookie(response), csrf };
}

function readCookie(response: Response): string {
  const first = response.headers['set-cookie']?.[0];
  if (typeof first !== 'string') throw new Error('Expected auth cookie.');
  return first.split(';')[0] ?? '';
}

function applyEnvironment(plan: IsolatedPostgresPlan): void {
  process.env.NODE_ENV = 'test';
  process.env.CORS_ALLOWED_ORIGINS = ORIGIN;
  process.env.IDENTITY_THROTTLE_HMAC_SECRET = randomBytes(32).toString('base64url');
  process.env.DATABASE_HOST = plan.environment.IDENTITY_TEST_POSTGRES_HOST;
  process.env.DATABASE_PORT = plan.environment.IDENTITY_TEST_POSTGRES_PORT;
  process.env.DATABASE_USERNAME = plan.environment.IDENTITY_TEST_DATABASE_USER;
  process.env.DATABASE_PASSWORD = plan.environment.IDENTITY_TEST_DATABASE_PASSWORD;
  process.env.DATABASE_NAME = plan.databaseName;
  process.env.DATABASE_SCHEMA = plan.schemaName;
}

function loopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close((error) => {
        if (error) reject(error);
        else if (typeof address !== 'object' || address === null)
          reject(new Error('Missing address.'));
        else resolve(address.port);
      });
    });
  });
}
