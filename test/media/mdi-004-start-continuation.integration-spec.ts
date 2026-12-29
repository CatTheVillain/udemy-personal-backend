import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

import type { MediaFileEffectsDispatchReceipt } from '../../src/modules/media/application/contracts/media-file-effects.contracts';
import type {
  MediaIngestResult,
  MediaValidatedFile,
} from '../../src/modules/media/application/contracts/media-ingest.contracts';
import type {
  MediaFinalizationReservationResult,
  MediaSourceIngressPort,
  MediaSpoolReservation,
} from '../../src/modules/media/application/interfaces/media-source-ingress.port';
import { TypeOrmMediaFileFinalizationComposer } from '../../src/modules/media/infrastructure/composition/typeorm-media-file-finalization-composer';
import { TypeOrmMediaStartAdmissionFactory } from '../../src/modules/media/infrastructure/composition/typeorm-media-start-admission.factory';
import { TypeOrmMediaImmutableContentFactory } from '../../src/modules/media/infrastructure/persistence/typeorm-media-immutable-content.factory';
import { insertMediaAssociation, promoteFile } from '../catalog/catalog-media-binding.fixture';
import { type MediaTestDatabase, startMediaTestDatabase } from './mdi-001.fixture';
import { MDI003_PDF_FIXTURE as PDF } from './mdi-003.fixture';
import {
  association,
  authoring,
  catalogState,
  effectsFor,
  fileStart,
  initialDraft,
  reservations,
} from './mdi-004-oracle.fixture';

type BeforeIngress = () => Promise<void>;

describe('MDI-004 START private FILE continuation on PostgreSQL', () => {
  let database: MediaTestDatabase;
  let start: TypeOrmMediaStartAdmissionFactory;

  beforeAll(async () => {
    database = await startMediaTestDatabase();
    start = new TypeOrmMediaStartAdmissionFactory(database.source);
  });

  afterAll(async () => {
    await database?.close();
  });

  it('AC05/06 retains legacy submit readiness then advances exact FILE after SUBMITTED through recovery, READY, and CAS', async () => {
    const draft = await initialDraft(database, ['PDF']);
    await insertMediaAssociation(database, draft, draft.lesson);
    const catalog = authoring(database.observer);
    const selection = {
      actorId: draft.ownerId,
      courseId: draft.courseId,
      revisionId: draft.catalogSnapshotId,
    };
    const request = fileStart(draft);
    const admission = await start.start(request);
    expect(admission).toMatchObject({ kind: 'FILE', reservation: { kind: 'CREATED' } });
    if (admission.kind !== 'FILE') throw new Error('Expected a committed FILE reservation.');
    const { reservation } = admission;
    const { generationId } = reservation.reference;
    const ingress = new BoundedPdfIngress(() => assertAllocateAdmission(database, generationId));
    const composer = new TypeOrmMediaFileFinalizationComposer(database.source, ingress);
    expect(await reservations(database, draft.courseId)).toMatchObject([
      {
        course_revision_id: draft.catalogSnapshotId,
        stable_lesson_id: draft.lesson.stableLessonId,
        content_provenance_id: draft.lesson.contentProvenanceId,
        content_kind: 'PDF',
        owner_id: draft.ownerId,
        state: 'PENDING',
        content_ref: reservation.reference.contentRef,
      },
    ]);
    expect(await effectsFor(database, generationId)).toMatchObject([
      {
        media_upload_sessions: [{ id: reservation.sessionId, state: 'OPEN' }],
        media_effect_intents: [
          { id: reservation.initialIntentId, stage: 'ALLOCATE', state: 'PENDING' },
        ],
        media_stage_fences: null,
        media_file_effect_outbox: null,
        media_file_effect_sources: null,
        media_file_effect_bytes: null,
      },
    ]);
    expect(ingress.reserveCalls).toBe(0);
    await expect(start.start(request)).resolves.toEqual({
      kind: 'FILE',
      reservation: { ...reservation, kind: 'REPLAY' },
    });

    await expect(catalog.submit(selection)).resolves.toEqual({ kind: 'media_source_not_ready' });
    await promoteFile(database, draft.lesson);
    await expect(catalog.submit(selection)).resolves.toMatchObject({ kind: 'submitted' });
    const submitted = await catalogState(database, draft.courseId);
    await expect(start.start(request)).resolves.toEqual({ kind: 'DENIED' });
    await expect(start.start(fileStart(draft))).resolves.toEqual({ kind: 'DENIED' });
    expect(ingress.reserveCalls).toBe(0);

    const enqueued = await composer.enqueueCommittedReservation(reservation, inputBody());
    expect(enqueued).toMatchObject({
      kind: 'ENQUEUED',
      receipt: { generationId, sessionId: reservation.sessionId, stage: 'ALLOCATE', attempt: 1 },
    });
    if (enqueued.kind !== 'ENQUEUED')
      throw new Error(`Expected exact committed ALLOCATE, got ${enqueued.kind}`);
    expect(ingress.reserveCalls).toBe(1);
    await expect(composer.enqueueCommittedReservation(reservation, inputBody())).resolves.toEqual({
      kind: 'REPLAY',
      receipt: enqueued.receipt,
    });
    expect(ingress.reserveCalls).toBe(1);
    await expect(composer.advance(enqueued.receipt)).resolves.toMatchObject({ kind: 'COMPLETED' });

    const oldWrite = await composer.recover({ generationId, stage: 'WRITE' });
    if (oldWrite.kind !== 'RECOVERED')
      throw new Error(`Expected initial WRITE authority, got ${oldWrite.kind}`);
    await waitForLeaseExpiry(database, oldWrite.receipt);
    const recovered = new TypeOrmMediaFileFinalizationComposer(database.observer, ingress);
    const freshWrite = await recovered.recover({ generationId, stage: 'WRITE' });
    expect(freshWrite).toMatchObject({
      kind: 'RECOVERED',
      receipt: {
        generationId,
        operationKey: oldWrite.receipt.operationKey,
        fenceToken: oldWrite.receipt.fenceToken + 1,
      },
    });
    if (freshWrite.kind !== 'RECOVERED')
      throw new Error('Expected current WRITE after natural lease expiry.');
    expect(freshWrite.receipt.receiptId).not.toBe(oldWrite.receipt.receiptId);
    const beforeStale = await effectsFor(database, generationId);
    expect(beforeStale).toMatchObject([
      { media_file_effect_bytes: null, media_finalize_receipts: null },
    ]);
    await expect(composer.advance(oldWrite.receipt)).resolves.toEqual({
      kind: 'STALE_OR_CONFLICT',
    });
    expect(await effectsFor(database, generationId)).toEqual(beforeStale);
    await expect(recovered.advance(freshWrite.receipt)).resolves.toMatchObject({
      kind: 'COMPLETED',
    });

    const finalized = await recovered.recover({ generationId, stage: 'FINALIZE' });
    if (finalized.kind !== 'RECOVERED')
      throw new Error(`Expected exact FINALIZE, got ${finalized.kind}`);
    await expect(recovered.advance(finalized.receipt)).resolves.toMatchObject({
      kind: 'COMPLETED',
      ready: { kind: 'RECORDED', reference: reservation.reference },
    });
    const { schema } = database;
    await expect(
      database.observer.query(
        `SELECT operation_key, fence_token::int, sha256, bytes
       FROM ${schema}.media_file_effect_bytes WHERE generation_id = $1`,
        [generationId],
      ),
    ).resolves.toEqual([
      {
        operation_key: freshWrite.receipt.operationKey,
        fence_token: freshWrite.receipt.fenceToken,
        sha256: PDF.sha256,
        bytes: PDF.bytes,
      },
    ]);
    await expect(
      database.observer.query(
        `SELECT stage, adapter_identity, state FROM ${schema}.media_file_effect_operations
       WHERE generation_id = $1 ORDER BY stage`,
        [generationId],
      ),
    ).resolves.toEqual(
      ['ALLOCATE', 'FINALIZE', 'WRITE'].map((stage) => ({
        stage,
        adapter_identity: 'postgres-bytea/v1',
        state: 'COMPLETED',
      })),
    );

    const media = new TypeOrmMediaImmutableContentFactory(database.observer);
    await expect(
      media.readExactContent({
        association: association(draft),
        contentRef: reservation.reference.contentRef,
        bindingVersion: reservation.reference.bindingVersion,
      }),
    ).resolves.toEqual({ kind: 'READY', reference: reservation.reference });
    const activation = {
      association: association(draft),
      contentKind: 'PDF' as const,
      contentRef: reservation.reference.contentRef,
      expectedContentVersion: 0,
    };
    await expect(media.activate(activation)).resolves.toEqual({
      kind: 'ACTIVATED',
      activeRef: reservation.reference.contentRef,
      contentVersion: 1,
    });
    await expect(media.activate(activation)).resolves.toEqual({ kind: 'CONFLICT' });
    expect(await catalogState(database, draft.courseId)).toEqual(submitted);
  });

  it('AC06 needs the exact resubmitted bytes when the first committed ALLOCATE has no durable source', async () => {
    const draft = await initialDraft(database, ['PDF']);
    const admission = await start.start(fileStart(draft));
    if (admission.kind !== 'FILE') throw new Error('Expected committed FILE.');
    const { reservation } = admission;
    const { generationId } = reservation.reference;
    const ingress = new BoundedPdfIngress(
      () => assertAllocateAdmission(database, generationId),
      true,
    );
    const composer = new TypeOrmMediaFileFinalizationComposer(database.source, ingress);
    const interrupted = inputBody();
    const read = jest.spyOn(interrupted, '_read');
    await expect(composer.enqueueCommittedReservation(reservation, interrupted)).resolves.toEqual({
      kind: 'UNAVAILABLE',
    });
    expect(read).not.toHaveBeenCalled();
    const scheduled = await effectsFor(database, generationId);
    expect(scheduled).toMatchObject([
      {
        media_file_effect_sources: null,
        media_file_effect_bytes: null,
        media_file_effect_outbox: [{ stage: 'ALLOCATE', status: 'PENDING', attempt: 2 }],
      },
    ]);
    await expect(composer.recover({ generationId, stage: 'ALLOCATE' })).resolves.toEqual({
      kind: 'STALE_OR_CONFLICT',
    });
    expect(await effectsFor(database, generationId)).toEqual(scheduled);
    await waitForDatabaseDeadline(
      database,
      `
      SELECT retry_at <= clock_timestamp() AS due FROM ${database.schema}.media_file_effect_outbox
      WHERE generation_id = $1 AND stage = 'ALLOCATE' AND status = 'PENDING'`,
      [generationId],
    );
    await expect(composer.recover({ generationId, stage: 'ALLOCATE' })).resolves.toEqual({
      kind: 'STALE_OR_CONFLICT',
    });
    const resumed = await composer.enqueueCommittedReservation(reservation, inputBody());
    expect(resumed).toMatchObject({
      kind: 'ENQUEUED',
      receipt: { generationId, sessionId: reservation.sessionId, stage: 'ALLOCATE', attempt: 2 },
    });
    if (resumed.kind !== 'ENQUEUED') throw new Error('Expected successful exact resubmission.');
    expect(await effectsFor(database, generationId)).toMatchObject([
      {
        media_file_effect_sources: [
          {
            sha256: PDF.sha256,
            byte_length: PDF.byteLength,
            adapter_identity: 'postgres-bytea/v1',
          },
        ],
        media_file_effect_bytes: null,
      },
    ]);
    await expect(composer.advance(resumed.receipt)).resolves.toMatchObject({ kind: 'COMPLETED' });
    expect(ingress.reserveCalls).toBe(2);
  });
});

async function assertAllocateAdmission(
  database: MediaTestDatabase,
  generationId: string,
): Promise<void> {
  const { schema } = database;
  await expect(
    database.observer.query(
      `SELECT work.status, work.stage, fence.state AS fence, source.generation_id AS existing_source
       FROM ${schema}.media_file_effect_outbox work JOIN ${schema}.media_stage_fences fence
         ON fence.generation_id = work.generation_id AND fence.stage = work.stage
        AND fence.token = work.fence_token AND fence.attempt = work.attempt
       LEFT JOIN ${schema}.media_file_effect_sources source ON source.generation_id = work.generation_id
       WHERE work.generation_id = $1 AND work.stage = 'ALLOCATE'`,
      [generationId],
    ),
  ).resolves.toEqual([
    { status: 'LEASED', stage: 'ALLOCATE', fence: 'ACTIVE', existing_source: null },
  ]);
}

async function waitForLeaseExpiry(
  database: MediaTestDatabase,
  receipt: MediaFileEffectsDispatchReceipt,
): Promise<void> {
  const { schema } = database;
  await waitForDatabaseDeadline(
    database,
    `
    SELECT work.leased_until <= clock_timestamp() AND fence.expires_at <= clock_timestamp() AS due
      FROM ${schema}.media_file_effect_outbox work JOIN ${schema}.media_stage_fences fence
        ON fence.generation_id = work.generation_id AND fence.stage = work.stage
       AND fence.token = work.fence_token AND fence.attempt = work.attempt
     WHERE work.id = $1 AND work.fence_token = $2 AND work.status = 'LEASED'`,
    [receipt.outboxId, receipt.fenceToken],
  );
}

async function waitForDatabaseDeadline(
  database: MediaTestDatabase,
  sql: string,
  parameters: unknown[],
): Promise<void> {
  const deadline = Date.now() + 45_000;
  do {
    const rows: readonly { due: boolean }[] = await database.observer.query(sql, parameters);
    if (rows.length !== 1) throw new Error('Expected the exact live database deadline.');
    if (rows[0]?.due === true) return;
    await delay(150);
  } while (Date.now() < deadline);
  throw new Error('The exact private work deadline did not elapse.');
}

function inputBody(): Readable {
  return Readable.from([Buffer.from(PDF.bytes)]);
}

/** Test-local ingress validates the supplied bytes and keeps real BYTEA effects behind the composer. */
class BoundedPdfIngress implements MediaSourceIngressPort {
  public reserveCalls = 0;

  public constructor(
    private readonly beforeIngress: BeforeIngress,
    private readonly busyFirst = false,
  ) {}

  public async reserveForFinalization(): Promise<MediaFinalizationReservationResult> {
    this.reserveCalls += 1;
    await this.beforeIngress();
    if (this.busyFirst && this.reserveCalls === 1) return { kind: 'BUSY' };
    return { kind: 'RESERVED', reservation: await this.reserve() };
  }

  public async reserve(): Promise<MediaSpoolReservation> {
    let staged: Buffer | undefined;
    return {
      validate: async (body, expected): Promise<MediaIngestResult<MediaValidatedFile>> => {
        let bytes = Buffer.alloc(0);
        for await (const chunk of body) {
          if (!Buffer.isBuffer(chunk) || bytes.length + chunk.length > PDF.byteLength)
            return { kind: 'refused', reason: 'INVALID_INPUT' };
          bytes = Buffer.concat([bytes, chunk]);
        }
        if (
          expected.kind !== 'PDF' ||
          expected.byteLength !== PDF.byteLength ||
          expected.sha256 !== PDF.sha256 ||
          !bytes.equals(PDF.bytes)
        )
          return { kind: 'refused', reason: 'INVALID_INPUT' };
        staged = bytes;
        return { kind: 'ok', value: expected };
      },
      openReadStream: (): Readable => {
        if (staged === undefined)
          throw new Error('No validated bytes in this fixture reservation.');
        return Readable.from([staged]);
      },
      release: async (): Promise<void> => {
        staged = undefined;
      },
    };
  }
}
