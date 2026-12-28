import { createHash, randomUUID } from 'node:crypto';
import { readFile, statfs } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

import { Global, Module, type DynamicModule, type INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DataSource, type EntityManager } from 'typeorm';

import type {
  MediaAdmittedLesson,
  MediaFileGenerationRef,
  MediaReserveFileResult,
} from '../../src/modules/media/application/contracts/media-immutable-content.contracts';
import type { MediaFileKind } from '../../src/modules/media/application/contracts/media-source.contracts';
import { MAX_MEDIA_FILE_BYTES } from '../../src/modules/media/application/contracts/media-ingest.contracts';
import type { MediaFileEffectsDispatchReceipt } from '../../src/modules/media/application/contracts/media-file-effects.contracts';
import type {
  MediaFinalizationReservationResult,
  MediaSourceIngressPort,
  MediaSpoolReservation,
} from '../../src/modules/media/application/interfaces/media-source-ingress.port';
import { createIdentityDatabaseOptions } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import { MediaPrivateFinalizationModule } from '../../src/modules/media/infrastructure/composition/media-private-finalization.module';
import { TypeOrmMediaFileFinalizationComposer } from '../../src/modules/media/infrastructure/composition/typeorm-media-file-finalization-composer';
import { TypeOrmMediaImmutableContentFactory } from '../../src/modules/media/infrastructure/persistence/typeorm-media-immutable-content.factory';
import { MEDIA_QUALIFIED_LOCAL_INGRESS } from '../../src/modules/media/infrastructure/media-qualified-local.providers';
import {
  type BindingCourse,
  insertBindingCourse,
  newBindingLesson,
} from '../catalog/catalog-media-binding.fixture';
import { type MediaTestDatabase } from './mdi-001.fixture';

interface ProofFixture {
  readonly byteLength: number;
  readonly fileName: string;
  readonly kind: MediaFileKind;
  readonly sha256: string;
}

interface ReservedFile {
  readonly reference: MediaFileGenerationRef;
  readonly reservation: MediaReserveFileResult;
}

interface PersistedSource {
  readonly byteLength: number;
  readonly bytes: Buffer;
  readonly generationId: string;
  readonly kind: MediaFileKind;
  readonly sha256: string;
}

interface BusyAllocateState {
  readonly attempt: number;
  readonly fence_due: boolean;
  readonly fence_token: string;
  readonly operation_key: string;
  readonly retry_due: boolean;
  readonly status: string;
}

const FIXTURES: readonly ProofFixture[] = [
  {
    fileName: 'sample.mp4',
    kind: 'VIDEO',
    byteLength: 1786,
    sha256: '04ba63f7845004fe197ef211d5109dcd674a388f0b2f2907936c89f9f7e9b6d1',
  },
  {
    fileName: 'sample.pdf',
    kind: 'PDF',
    byteLength: 464,
    sha256: 'f157a13c779eebed9edfa228c4e9d10d777a2489b5d3e49df5f9fadf86a0eca2',
  },
];

/** Supplies the actual isolated TypeORM connection to the registered production Media module. */
@Global()
@Module({})
class MediaProofDataSourceModule {
  public static register(dataSource: DataSource): DynamicModule {
    return {
      module: MediaProofDataSourceModule,
      providers: [{ provide: DataSource, useValue: dataSource }],
      exports: [DataSource],
    };
  }
}

@Module({})
class MediaProofApplicationModule {}

interface FinalizationApplication {
  readonly composer: TypeOrmMediaFileFinalizationComposer;
  readonly context: INestApplicationContext;
  readonly ingress: MediaSourceIngressPort;
}

async function openFinalizationApplication(
  dataSource: DataSource,
): Promise<FinalizationApplication> {
  const context = await NestFactory.createApplicationContext({
    module: MediaProofApplicationModule,
    imports: [MediaProofDataSourceModule.register(dataSource), MediaPrivateFinalizationModule],
  });
  return {
    context,
    composer: context.get(TypeOrmMediaFileFinalizationComposer),
    ingress: context.get<MediaSourceIngressPort>(MEDIA_QUALIFIED_LOCAL_INGRESS),
  };
}

async function main(): Promise<void> {
  const schema = schemaForRun(requiredEnvironment('MDI003_RUN_ID'));
  const connection = {
    host: requiredEnvironment('MDI003_PG_HOST'),
    port: Number(requiredEnvironment('MDI003_PG_PORT')),
    username: requiredEnvironment('MDI003_PG_USER'),
    password: requiredEnvironment('MDI003_PG_PASSWORD'),
    database: requiredEnvironment('MDI003_PG_DATABASE'),
  };
  const bootstrap = new DataSource(
    createIdentityDatabaseOptions({ ...connection, schema: 'public' }),
  );
  await bootstrap.initialize();
  try {
    await bootstrap.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
  } finally {
    await bootstrap.destroy();
  }
  const source = new DataSource(createIdentityDatabaseOptions({ ...connection, schema }));
  const observer = new DataSource(createIdentityDatabaseOptions({ ...connection, schema }));
  let application: FinalizationApplication | undefined;
  try {
    await source.initialize();
    await observer.initialize();
    await source.runMigrations();
    const database: MediaTestDatabase = {
      source,
      observer,
      schema: `"${schema}"`,
      close: async () => {
        await Promise.all([source.destroy(), observer.destroy()]);
      },
      migrate: async () => undefined,
    };
    application = await openFinalizationApplication(source);
    const phase = requiredEnvironment('MDI003_PROOF_PHASE');
    if (phase === 'prepare') {
      for (const fixture of FIXTURES)
        await prepareDurableSource(database, application.composer, fixture);
      marker('prepare', FIXTURES);
    } else if (phase === 'resume') {
      await resumeDurableSources(database, application.composer);
      marker('resume', FIXTURES);
    } else if (phase === 'full') {
      await proveQualifiedSpoolCongestion(database, application, FIXTURES);
      for (const fixture of FIXTURES) {
        await proveCurrentWorkerOrder(database, application.composer, fixture);
        await proveJoinedFile(database, application.composer, fixture);
      }
      marker('full', FIXTURES);
    } else {
      throw new Error('Unsupported MDI-003 proof phase.');
    }
  } finally {
    await application?.context.close();
    if (source.isInitialized) await source.destroy();
    if (observer.isInitialized) await observer.destroy();
  }
}

async function proveQualifiedSpoolCongestion(
  database: MediaTestDatabase,
  application: FinalizationApplication,
  fixtures: readonly ProofFixture[],
): Promise<void> {
  const video = fixtures.find((fixture) => fixture.kind === 'VIDEO');
  const pdf = fixtures.find((fixture) => fixture.kind === 'PDF');
  if (video === undefined || pdf === undefined)
    throw new Error('Expected one valid VIDEO and PDF fixture for qualified spool admission.');
  const reserveForFinalization = application.ingress.reserveForFinalization;
  if (reserveForFinalization === undefined)
    throw new Error('The registered production ingress lacks classified finalization admission.');
  const videoSlot = await reserveForFinalization.call(
    application.ingress,
    video.kind,
    video.byteLength,
  );
  const videoReservation = reservedSpool(videoSlot, 'VIDEO');
  let pdfReservation: MediaSpoolReservation | undefined;
  try {
    const pdfSlot = await reserveForFinalization.call(
      application.ingress,
      pdf.kind,
      pdf.byteLength,
    );
    pdfReservation = reservedSpool(pdfSlot, 'PDF');
    const filesystem = await statfs(requiredEnvironment('MEDIA_LOCAL_SPOOL_DIR'));
    const oversizedLength = filesystem.bsize * filesystem.blocks + 1;
    assert.deepEqual(
      await reserveForFinalization.call(application.ingress, pdf.kind, oversizedLength),
      { kind: 'UNAVAILABLE' },
    );
    assert.deepEqual(
      await reserveForFinalization.call(application.ingress, pdf.kind, pdf.byteLength),
      { kind: 'BUSY' },
    );
    if (oversizedLength <= MAX_MEDIA_FILE_BYTES.PDF)
      await proveOversizedAllocateRefusal(database, application.composer, pdf, oversizedLength);

    const bytes = await readFixtureBytes(pdf);
    const draft = await makeDraft(database, pdf.kind);
    const reserved = await reserve(database, application.composer, draft, pdf);
    const body = new ObservedReadable(bytes);
    assert.deepEqual(
      await application.composer.enqueueCommittedReservation(reserved.reservation, body),
      { kind: 'UNAVAILABLE' },
    );
    assert.equal(body.readCalls, 0);
    const busy = await busyAllocateState(database, reserved.reference.generationId);
    assert.equal(busy.status, 'PENDING');
    assert.equal(busy.attempt, 2);
    assert.equal(busy.fence_due, false);
    assert.equal(busy.fence_token, '2');
    assert.equal(busy.retry_due, false);
    assert.deepEqual(
      await application.composer.recover({
        generationId: reserved.reference.generationId,
        stage: 'ALLOCATE',
      }),
      { kind: 'STALE_OR_CONFLICT' },
    );
    await assertNoSourceOrReady(database, reserved.reference.generationId);

    await Promise.all([videoReservation.release(), pdfReservation.release()]);
    pdfReservation = undefined;
    const expired = await awaitAllocatePendingFenceExpiry(
      database,
      reserved.reference.generationId,
    );
    assert.equal(expired.operation_key, busy.operation_key);
    assert.equal(expired.attempt, busy.attempt);
    assert.equal(expired.fence_token, busy.fence_token);
    const resumed = await application.composer.enqueueCommittedReservation(
      reserved.reservation,
      Readable.from([bytes]),
    );
    assert.equal(resumed.kind, 'ENQUEUED');
    if (resumed.kind !== 'ENQUEUED') throw new Error('Expected a normal same-reservation retry.');
    assert.equal(resumed.receipt.operationKey, busy.operation_key);
    assert.equal(resumed.receipt.attempt, busy.attempt);
    assert.equal(resumed.receipt.fenceToken, Number(busy.fence_token) + 1);
    assert.equal((await application.composer.advance(resumed.receipt)).kind, 'COMPLETED');
    await consumeRecovered(application.composer, reserved.reference.generationId, 'WRITE');
    const finalized = await consumeRecovered(
      application.composer,
      reserved.reference.generationId,
      'FINALIZE',
    );
    assert.equal(finalized.ready?.kind, 'RECORDED');
    await assertDurableReady(database, reserved.reference.generationId, bytes, pdf);
  } finally {
    await Promise.all([
      videoReservation.release(),
      pdfReservation === undefined ? Promise.resolve() : pdfReservation.release(),
    ]);
  }
}

async function proveOversizedAllocateRefusal(
  database: MediaTestDatabase,
  composer: TypeOrmMediaFileFinalizationComposer,
  pdf: ProofFixture,
  oversizedLength: number,
): Promise<void> {
  const draft = await makeDraft(database, pdf.kind);
  const reserved = await reserve(database, composer, draft, {
    ...pdf,
    byteLength: oversizedLength,
  });
  const body = new ObservedReadable(Buffer.alloc(0));
  assert.deepEqual(await composer.enqueueCommittedReservation(reserved.reservation, body), {
    kind: 'UNAVAILABLE',
  });
  assert.equal(body.readCalls, 0);
  const terminal: readonly unknown[] = await database.observer.query(
    `SELECT outbox.attempt, outbox.status, outbox.terminal_reason,
            receipt.status AS receipt_status, receipt.terminal_reason AS receipt_reason
       FROM ${database.schema}.media_file_effect_outbox outbox
       JOIN ${database.schema}.media_file_effect_work_receipts receipt ON receipt.outbox_id=outbox.id
      WHERE outbox.generation_id=$1 AND outbox.stage='ALLOCATE'`,
    [reserved.reference.generationId],
  );
  assert.deepEqual(terminal, [
    {
      attempt: 1,
      status: 'TERMINAL',
      terminal_reason: 'CAPABILITY_UNAVAILABLE',
      receipt_status: 'TERMINAL',
      receipt_reason: 'CAPABILITY_UNAVAILABLE',
    },
  ]);
  await assertNoSourceOrReady(database, reserved.reference.generationId);
}

async function prepareDurableSource(
  database: MediaTestDatabase,
  composer: TypeOrmMediaFileFinalizationComposer,
  fixture: ProofFixture,
): Promise<void> {
  const bytes = await readFixtureBytes(fixture);
  const draft = await makeDraft(database, fixture.kind);
  const reserved = await reserve(database, composer, draft, fixture);
  const enqueued = await composer.enqueueCommittedReservation(
    reserved.reservation,
    Readable.from([bytes]),
  );
  assert.equal(enqueued.kind, 'ENQUEUED');
  const stored = await readPersistedSources(database);
  assert.equal(
    stored.some((source) => source.generationId === reserved.reference.generationId),
    true,
  );
}

async function resumeDurableSources(
  database: MediaTestDatabase,
  composer: TypeOrmMediaFileFinalizationComposer,
): Promise<void> {
  const persisted = await readPersistedSources(database);
  assert.equal(persisted.length, FIXTURES.length);
  for (const source of persisted) {
    const fixture = fixtureFor(source);
    const expected = await readFixtureBytes(fixture);
    assert.equal(source.bytes.equals(expected), true);
    await awaitAllocateRecoveryDue(database, source.generationId);
    const allocate = await composer.recover({
      generationId: source.generationId,
      stage: 'ALLOCATE',
    });
    assert.equal(allocate.kind, 'RECOVERED');
    if (allocate.kind !== 'RECOVERED') throw new Error('Expected recovered ALLOCATE receipt.');
    assert.equal((await composer.advance(allocate.receipt)).kind, 'COMPLETED');
    await consumeRecovered(composer, source.generationId, 'WRITE');
    const finalized = await consumeRecovered(composer, source.generationId, 'FINALIZE');
    assert.equal(finalized.ready?.kind, 'RECORDED');
  }
}

interface AllocateRecoveryLease {
  readonly fence_due: boolean | null;
  readonly leased_until: Date | null;
  readonly outbox_due: boolean | null;
  readonly status: string;
}

/**
 * A clean worker restart must not synthetically expire an old worker lease. The new worker
 * observes PostgreSQL's clock until the persisted ALLOCATE authority becomes recoverable.
 */
async function awaitAllocateRecoveryDue(
  database: MediaTestDatabase,
  generationId: string,
): Promise<void> {
  const timeoutAt = Date.now() + 45_000;
  for (;;) {
    const rows: readonly AllocateRecoveryLease[] = await database.observer.query(
      `SELECT outbox.status, outbox.leased_until,
              (outbox.leased_until IS NULL OR outbox.leased_until <= clock_timestamp()) AS outbox_due,
              (fence.expires_at <= clock_timestamp()) AS fence_due
         FROM ${database.schema}.media_file_effect_outbox outbox
         JOIN ${database.schema}.media_stage_fences fence
           ON fence.generation_id = outbox.generation_id AND fence.stage = outbox.stage
        WHERE outbox.generation_id = $1 AND outbox.stage = 'ALLOCATE'`,
      [generationId],
    );
    const lease = rows[0];
    if (rows.length !== 1 || lease === undefined)
      throw new Error('Expected one persisted ALLOCATE outbox/fence before recovery.');
    if (lease.status !== 'LEASED' || lease.leased_until === null)
      throw new Error('Prepare must preserve one live ALLOCATE lease for restart recovery.');
    if (lease.outbox_due === true && lease.fence_due === true) return;
    if (Date.now() >= timeoutAt)
      throw new Error(
        `ALLOCATE lease did not become due within 45 seconds (status=${lease.status}, leasedUntil=${String(lease.leased_until)}).`,
      );
    await delay(250);
  }
}

async function awaitAllocatePendingFenceExpiry(
  database: MediaTestDatabase,
  generationId: string,
): Promise<BusyAllocateState> {
  const timeoutAt = Date.now() + 45_000;
  for (;;) {
    const state = await busyAllocateState(database, generationId);
    if (state.status === 'PENDING' && state.retry_due === true && state.fence_due === true)
      return state;
    if (Date.now() >= timeoutAt)
      throw new Error(
        'Classified ALLOCATE retry did not outlive its pending fence within 45 seconds.',
      );
    await delay(250);
  }
}

async function busyAllocateState(
  database: MediaTestDatabase,
  generationId: string,
): Promise<BusyAllocateState> {
  const rows: readonly BusyAllocateState[] = await database.observer.query(
    `SELECT outbox.status, outbox.attempt, outbox.fence_token::text, outbox.operation_key,
            (outbox.retry_at <= clock_timestamp()) AS retry_due,
            (fence.expires_at <= clock_timestamp()) AS fence_due
       FROM ${database.schema}.media_file_effect_outbox outbox
       JOIN ${database.schema}.media_stage_fences fence
         ON fence.generation_id=outbox.generation_id AND fence.stage=outbox.stage
            AND fence.token=outbox.fence_token
      WHERE outbox.generation_id=$1 AND outbox.stage='ALLOCATE'`,
    [generationId],
  );
  const state = rows[0];
  if (rows.length !== 1 || state === undefined)
    throw new Error('Expected one classified ALLOCATE retry state.');
  return state;
}

async function assertNoSourceOrReady(
  database: MediaTestDatabase,
  generationId: string,
): Promise<void> {
  const rows: readonly {
    readonly bytes: number;
    readonly ready: string;
    readonly source: number;
  }[] = await database.observer.query(
    `SELECT
       (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_sources
         WHERE generation_id=$1) AS source,
       (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_bytes
         WHERE generation_id=$1) AS bytes,
       (SELECT state FROM ${database.schema}.media_immutable_content WHERE id=$1) AS ready`,
    [generationId],
  );
  assert.deepEqual(rows, [{ source: 0, bytes: 0, ready: 'PENDING' }]);
}

function reservedSpool(
  result: MediaFinalizationReservationResult,
  kind: MediaFileKind,
): MediaSpoolReservation {
  if (result.kind !== 'RESERVED')
    throw new Error(`Expected qualified ${kind} spool reservation, got ${result.kind}.`);
  return result.reservation;
}

async function proveJoinedFile(
  database: MediaTestDatabase,
  composer: TypeOrmMediaFileFinalizationComposer,
  fixture: ProofFixture,
): Promise<void> {
  const bytes = await readFixtureBytes(fixture);
  const draft = await makeDraft(database, fixture.kind);
  const reserved = await reserve(database, composer, draft, fixture);
  const enqueued = await composer.enqueueCommittedReservation(
    reserved.reservation,
    Readable.from([bytes]),
  );
  assert.equal(enqueued.kind, 'ENQUEUED');
  if (enqueued.kind !== 'ENQUEUED') throw new Error('Expected durable ALLOCATE receipt.');
  const allocate = await composer.advance(enqueued.receipt);
  assert.equal(allocate.kind, 'COMPLETED');
  const oldWrite = await composer.recover({
    generationId: reserved.reference.generationId,
    stage: 'WRITE',
  });
  assert.equal(oldWrite.kind, 'RECOVERED');
  if (oldWrite.kind !== 'RECOVERED') throw new Error('Expected first WRITE receipt.');
  // Worker B is not allowed to replace an authority until both persisted deadlines pass
  // according to PostgreSQL itself; no immutable fence state is modified by this proof.
  await awaitWriteRecoveryDue(database, oldWrite.receipt);
  const workerApplication = await openFinalizationApplication(database.observer);
  try {
    const currentWrite = await workerApplication.composer.recover({
      generationId: reserved.reference.generationId,
      stage: 'WRITE',
    });
    assert.equal(currentWrite.kind, 'RECOVERED');
    if (currentWrite.kind !== 'RECOVERED') throw new Error('Expected B reissued WRITE receipt.');
    assert.equal(currentWrite.receipt.operationKey, oldWrite.receipt.operationKey);
    assert.equal(currentWrite.receipt.attempt, oldWrite.receipt.attempt);
    assert.equal(currentWrite.receipt.fenceToken, oldWrite.receipt.fenceToken + 1);
    assert.deepEqual(await composer.advance(oldWrite.receipt), { kind: 'STALE_OR_CONFLICT' });
    assert.equal(await durableByteRowCount(database, reserved.reference.generationId), 0);
    assert.equal(
      (await workerApplication.composer.advance(currentWrite.receipt)).kind,
      'COMPLETED',
    );
    const finalized = await consumeRecovered(
      workerApplication.composer,
      reserved.reference.generationId,
      'FINALIZE',
    );
    assert.equal(finalized.kind, 'COMPLETED');
    if (finalized.kind !== 'COMPLETED') throw new Error('Expected FINALIZE completion.');
    assert.deepEqual(finalized.ready, { kind: 'RECORDED', reference: reserved.reference });
  } finally {
    await workerApplication.context.close();
  }

  const rows: readonly { bytes: Buffer; byte_length: string; sha256: string }[] =
    await database.observer.query(
      `SELECT bytes, byte_length::text, sha256 FROM ${database.schema}.media_file_effect_bytes
     WHERE generation_id = $1`,
      [reserved.reference.generationId],
    );
  assert.equal(rows.length, 1);
  const durable = rows[0];
  if (durable === undefined) throw new Error('Expected exactly one durable byte effect.');
  assert.equal(durable.bytes.equals(bytes), true);
  assert.equal(Number(durable.byte_length), fixture.byteLength);
  assert.equal(durable.sha256, fixture.sha256);
  await assertDurableReady(database, reserved.reference.generationId, bytes, fixture);
  const reader = new TypeOrmMediaImmutableContentFactory(database.observer);
  assert.deepEqual(
    await reader.readExactContent({
      association: {
        courseId: draft.courseId,
        courseRevisionId: draft.catalogSnapshotId,
        stableLessonId: draft.lesson.stableLessonId,
        contentProvenanceId: draft.lesson.contentProvenanceId ?? '',
      },
      contentRef: reserved.reference.contentRef,
      bindingVersion: reserved.reference.bindingVersion,
    }),
    { kind: 'READY', reference: reserved.reference },
  );
}

/**
 * PostgreSQL serializes A's current BYTEA mutation and B's later recovery.
 * B observes the completed WRITE through its durable successor and finishes the one FINALIZE.
 */
async function proveCurrentWorkerOrder(
  database: MediaTestDatabase,
  composer: TypeOrmMediaFileFinalizationComposer,
  fixture: ProofFixture,
): Promise<void> {
  const bytes = await readFixtureBytes(fixture);
  const draft = await makeDraft(database, fixture.kind);
  const reserved = await reserve(database, composer, draft, fixture);
  const enqueued = await composer.enqueueCommittedReservation(
    reserved.reservation,
    Readable.from([bytes]),
  );
  assert.equal(enqueued.kind, 'ENQUEUED');
  if (enqueued.kind !== 'ENQUEUED') throw new Error('Expected durable ALLOCATE receipt.');
  assert.equal((await composer.advance(enqueued.receipt)).kind, 'COMPLETED');
  const write = await composer.recover({
    generationId: reserved.reference.generationId,
    stage: 'WRITE',
  });
  assert.equal(write.kind, 'RECOVERED');
  if (write.kind !== 'RECOVERED') throw new Error('Expected current WRITE receipt.');
  assert.equal((await composer.advance(write.receipt)).kind, 'COMPLETED');
  await assertDurableWrite(database, reserved.reference.generationId, bytes, fixture);

  const workerB = await openFinalizationApplication(database.observer);
  try {
    assert.deepEqual(
      await workerB.composer.recover({
        generationId: reserved.reference.generationId,
        stage: 'WRITE',
      }),
      { kind: 'STALE_OR_CONFLICT' },
    );
    const finalize = await workerB.composer.recover({
      generationId: reserved.reference.generationId,
      stage: 'FINALIZE',
    });
    assert.equal(finalize.kind, 'RECOVERED');
    if (finalize.kind !== 'RECOVERED') throw new Error('Expected B FINALIZE receipt.');
    assert.deepEqual(await workerB.composer.advance(finalize.receipt), {
      kind: 'COMPLETED',
      receipt: finalize.receipt,
      ready: { kind: 'RECORDED', reference: reserved.reference },
    });
  } finally {
    await workerB.context.close();
  }
  await assertDurableReady(database, reserved.reference.generationId, bytes, fixture);
}

async function durableByteRowCount(
  database: MediaTestDatabase,
  generationId: string,
): Promise<number> {
  const rows: readonly { count: number }[] = await database.observer.query(
    `SELECT count(*)::integer AS count FROM ${database.schema}.media_file_effect_bytes WHERE generation_id=$1`,
    [generationId],
  );
  return rows[0]?.count ?? 0;
}

async function assertDurableWrite(
  database: MediaTestDatabase,
  generationId: string,
  bytes: Buffer,
  fixture: ProofFixture,
): Promise<void> {
  const rows: readonly {
    readonly byte_length: string;
    readonly bytes: Buffer;
    readonly completed_fences: string;
    readonly completed_outboxes: string;
    readonly completed_receipts: string;
    readonly sha256: string;
  }[] = await database.observer.query(
    `SELECT effect.bytes,effect.byte_length::text,effect.sha256,
            (SELECT count(*) FROM ${database.schema}.media_file_effect_outbox
              WHERE generation_id=$1 AND stage='WRITE' AND status='COMPLETED')::text AS completed_outboxes,
            (SELECT count(*) FROM ${database.schema}.media_file_effect_work_receipts receipt
              JOIN ${database.schema}.media_file_effect_outbox outbox ON outbox.id=receipt.outbox_id
              WHERE outbox.generation_id=$1 AND outbox.stage='WRITE' AND receipt.status='COMPLETED')::text AS completed_receipts,
            (SELECT count(*) FROM ${database.schema}.media_stage_fences
              WHERE generation_id=$1 AND stage='WRITE' AND state='COMPLETED')::text AS completed_fences
       FROM ${database.schema}.media_file_effect_bytes effect WHERE effect.generation_id=$1`,
    [generationId],
  );
  assert.equal(rows.length, 1);
  const row = rows[0];
  if (row === undefined) throw new Error('Expected one durable WRITE byte effect.');
  assert.equal(row.bytes.equals(bytes), true);
  assert.equal(Number(row.byte_length), fixture.byteLength);
  assert.equal(row.sha256, fixture.sha256);
  assert.equal(row.completed_outboxes, '1');
  assert.equal(row.completed_receipts, '1');
  assert.equal(row.completed_fences, '1');
}

async function assertDurableReady(
  database: MediaTestDatabase,
  generationId: string,
  bytes: Buffer,
  fixture: ProofFixture,
): Promise<void> {
  await assertDurableWrite(database, generationId, bytes, fixture);
  const rows: readonly {
    readonly consumed_finalize_count: string;
    readonly ready_count: string;
  }[] = await database.observer.query(
    `SELECT
         (SELECT count(*) FROM ${database.schema}.media_immutable_content WHERE id=$1 AND state='READY')::text AS ready_count,
         (SELECT count(*) FROM ${database.schema}.media_finalize_receipts
           WHERE generation_id=$1 AND status='VERIFIED' AND consumed_at IS NOT NULL)::text AS consumed_finalize_count`,
    [generationId],
  );
  assert.deepEqual(rows, [{ ready_count: '1', consumed_finalize_count: '1' }]);
}

interface WriteAuthorityDeadlines {
  readonly fence_due: boolean;
  readonly outbox_due: boolean;
  readonly status: string;
}

async function awaitWriteRecoveryDue(
  database: MediaTestDatabase,
  receipt: MediaFileEffectsDispatchReceipt,
): Promise<void> {
  const read = async (): Promise<WriteAuthorityDeadlines> => {
    const rows: readonly WriteAuthorityDeadlines[] = await database.observer.query(
      `SELECT outbox.status, (outbox.leased_until <= clock_timestamp()) AS outbox_due,
              (fence.expires_at <= clock_timestamp()) AS fence_due
         FROM ${database.schema}.media_file_effect_outbox outbox
         JOIN ${database.schema}.media_stage_fences fence
           ON fence.generation_id=outbox.generation_id AND fence.stage=outbox.stage AND fence.token=outbox.fence_token
        WHERE outbox.id=$1 AND outbox.generation_id=$2 AND outbox.stage='WRITE' AND outbox.fence_token=$3`,
      [receipt.outboxId, receipt.generationId, receipt.fenceToken],
    );
    const row = rows[0];
    if (rows.length !== 1 || row === undefined)
      throw new Error('Expected one persisted WRITE authority before worker B recovery.');
    return row;
  };
  const initial = await read();
  assert.equal(initial.status, 'LEASED');
  assert.equal(initial.outbox_due, false);
  assert.equal(initial.fence_due, false);
  const timeoutAt = Date.now() + 45_000;
  for (;;) {
    const current = await read();
    if (current.outbox_due === true && current.fence_due === true) return;
    if (Date.now() >= timeoutAt)
      throw new Error('WRITE authority did not become due within 45 seconds.');
    await delay(250);
  }
}

type RecoverableStage = 'WRITE' | 'FINALIZE';

async function consumeRecovered(
  composer: TypeOrmMediaFileFinalizationComposer,
  generationId: string,
  stage: RecoverableStage,
) {
  const recovered = await composer.recover({ generationId, stage });
  assert.equal(recovered.kind, 'RECOVERED');
  if (recovered.kind !== 'RECOVERED') throw new Error(`Expected recovered ${stage} receipt.`);
  const result = await composer.advance(recovered.receipt);
  assert.equal(result.kind, 'COMPLETED');
  return result;
}

async function readFixtureBytes(fixture: ProofFixture): Promise<Buffer> {
  const bytes = await readFile(`${requiredEnvironment('MDI003_FIXTURES')}/${fixture.fileName}`);
  assert.equal(bytes.length, fixture.byteLength);
  assert.equal(sha256(bytes), fixture.sha256);
  return bytes;
}

async function readPersistedSources(
  database: MediaTestDatabase,
): Promise<readonly PersistedSource[]> {
  return database.observer.query(
    `SELECT source.generation_id AS "generationId", content.content_kind AS kind,
            source.sha256, source.byte_length AS "byteLength", source.bytes
       FROM ${database.schema}.media_file_effect_sources source
       JOIN ${database.schema}.media_immutable_content content ON content.id = source.generation_id
      ORDER BY source.generation_id`,
  );
}

function fixtureFor(source: PersistedSource): ProofFixture {
  const fixture = FIXTURES.find(
    (candidate) =>
      candidate.kind === source.kind &&
      candidate.sha256 === source.sha256 &&
      candidate.byteLength === Number(source.byteLength),
  );
  if (fixture === undefined)
    throw new Error('Persisted source identity does not match a proof fixture.');
  return fixture;
}

async function reserve(
  database: MediaTestDatabase,
  composer: TypeOrmMediaFileFinalizationComposer,
  draft: BindingCourse,
  fixture: ProofFixture,
): Promise<ReservedFile> {
  const result = await database.source.transaction(async (manager) => {
    const admitted = await readAdmittedDraft(manager, database, draft);
    return composer.reserveInAdmission(manager, admitted, {
      idempotencyKey: randomUUID(),
      kind: fixture.kind,
      expectedPresentationVersion: 0,
      expectedSha256: fixture.sha256,
      expectedByteLength: fixture.byteLength,
      expiresAt: new Date(Date.now() + 600_000),
    });
  });
  return reservedFile(result);
}

async function makeDraft(database: MediaTestDatabase, kind: MediaFileKind): Promise<BindingCourse> {
  return insertBindingCourse(database, [newBindingLesson(kind)], false);
}

async function readAdmittedDraft(
  manager: EntityManager,
  database: MediaTestDatabase,
  draft: BindingCourse,
): Promise<MediaAdmittedLesson> {
  const rows: readonly Record<string, unknown>[] = await manager.query(
    `SELECT course.owner_id AS "ownerId", lesson.content_provenance_id AS provenance,
            lesson.media_source_kind AS kind
       FROM ${database.schema}.catalog_courses course
       JOIN ${database.schema}.catalog_course_revisions revision ON revision.course_id = course.id
       JOIN ${database.schema}.catalog_course_revision_lessons lesson ON lesson.course_revision_id = revision.id
      WHERE course.id = $1 AND course.owner_id = $2 AND revision.lifecycle = 'DRAFT'
        AND revision.id = $3 AND lesson.stable_lesson_id = $4`,
    [draft.courseId, draft.ownerId, draft.catalogSnapshotId, draft.lesson.stableLessonId],
  );
  const row = rows[0];
  if (
    rows.length !== 1 ||
    row === undefined ||
    typeof row.ownerId !== 'string' ||
    typeof row.provenance !== 'string' ||
    (row.kind !== 'VIDEO' && row.kind !== 'PDF')
  ) {
    throw new Error('Expected one exact owned DRAFT file fixture.');
  }
  return {
    actorId: row.ownerId,
    ownerId: row.ownerId,
    association: {
      courseId: draft.courseId,
      courseRevisionId: draft.catalogSnapshotId,
      stableLessonId: draft.lesson.stableLessonId,
      contentProvenanceId: row.provenance,
    },
    contentKind: row.kind,
  };
}

function reservedFile(result: MediaReserveFileResult): ReservedFile {
  assert.equal(result.kind, 'CREATED');
  if (result.kind !== 'CREATED') throw new Error('Expected a newly reserved file generation.');
  return {
    reservation: result,
    reference: result.reference,
  };
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) throw new Error(`Missing ${name}.`);
  return value;
}

function schemaForRun(runId: string): string {
  if (!/^[a-z0-9_-]{1,48}$/u.test(runId)) throw new Error('Unsafe MDI-003 run identity.');
  return `mdi003_${runId.replaceAll('-', '_')}`;
}

function sha256(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

class ObservedReadable extends Readable {
  public readCalls = 0;

  public constructor(private readonly bytes: Buffer) {
    super();
  }

  public override _read(_size: number): void {
    this.readCalls += 1;
    this.push(this.bytes);
    this.push(null);
  }
}

function marker(phase: string, fixtures: readonly ProofFixture[]): void {
  process.stdout.write(
    `${JSON.stringify({
      criterion: 'MDI3 joined VIDEO/PDF durable finalization',
      phase,
      verifiedScenarios: fixtures.map((fixture) => ({
        byteLength: fixture.byteLength,
        kind: fixture.kind,
        sha256: fixture.sha256,
      })),
    })}\n`,
  );
}

void main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exitCode = 1;
});
