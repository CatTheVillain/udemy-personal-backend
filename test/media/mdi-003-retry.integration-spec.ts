import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import { TypeOrmMediaImmutableContentFactory } from '../../src/modules/media/infrastructure/persistence/typeorm-media-immutable-content.factory';
import { TypeOrmMediaFileEffectsFactory } from '../../src/modules/media/infrastructure/persistence/typeorm-media-file-effects.factory';
import type {
  MediaFinalizationReservationResult,
  MediaSourceIngressPort,
  MediaSpoolReservation,
} from '../../src/modules/media/application/interfaces/media-source-ingress.port';
import type { MediaFileEffectsRuntimePort } from '../../src/modules/media/application/interfaces/media-file-effects.persistence';
import type {
  MediaFileEffectStage,
  MediaFileEffectsDispatchReceipt,
  MediaFileEffectsConsumeResult,
} from '../../src/modules/media/application/contracts/media-file-effects.contracts';
import type { MediaFileGenerationRef } from '../../src/modules/media/application/contracts/media-immutable-content.contracts';
import type { BindingCourse } from '../catalog/catalog-media-binding.fixture';
import { MDI003_PDF_FIXTURE } from './mdi-003.fixture';
import {
  type MediaTestDatabase,
  makeMediaDraft,
  readAdmittedFixture,
  startMediaTestDatabase,
} from './mdi-001.fixture';

interface ReservedFile {
  readonly initialIntentId: string;
  readonly reference: MediaFileGenerationRef;
  readonly sessionId: string;
}

interface OutboxState {
  readonly attempt: number;
  readonly fence_token: string;
  readonly retry_at: Date | null;
  readonly status: string;
}

interface PendingRetryDeadline {
  readonly fence_active: boolean;
  readonly retry_due: boolean;
  readonly status: string;
}

interface StageActivationState {
  readonly attempt: number;
  readonly fence_expires_at: Date;
  readonly fence_token: string;
  readonly leased_until: Date | null;
  readonly measured_at: Date;
  readonly operation_key: string;
  readonly outbox_id: string;
  readonly paired_deadline: boolean | null;
  readonly receipt_id: string;
  readonly receipt_status: string;
  readonly retry_at: Date | null;
  readonly status: string;
}

interface TerminalAllocateState {
  readonly operation_id: string;
  readonly operation_key: string;
  readonly operation_state: string;
  readonly outbox_id: string;
  readonly outbox_operation_id: string;
  readonly outbox_operation_key: string;
  readonly outbox_status: string;
  readonly receipt_operation_key: string;
  readonly receipt_outbox_id: string;
  readonly receipt_id: string;
  readonly receipt_status: string;
}

interface TerminalOutcome {
  readonly fence_state: string;
  readonly intent_state: string;
  readonly live_outbox: number;
  readonly operation_state: string;
  readonly outbox_reason: string;
  readonly outbox_status: string;
  readonly receipt_reason: string;
  readonly receipt_status: string;
}

interface RecoveryProbeObservation {
  readonly attempt: number;
  readonly fence_token: string;
  readonly operation_key: string;
  readonly outcome: string;
  readonly outbox_id: string;
  readonly receipt_id: string;
}

interface UncertaintyRecoveryState {
  readonly bytes: number;
  readonly fence_state: string;
  readonly finalization: number;
  readonly intent_state: string;
  readonly operation_state: string;
  readonly outbox_status: string;
  readonly ready: string;
  readonly receipt_status: string;
  readonly terminal_outbox: number;
}

describe('MDI-003 PostgreSQL private-finalization control plane', () => {
  let database: MediaTestDatabase;

  beforeAll(async () => {
    database = await startMediaTestDatabase();
  });

  afterAll(async () => {
    await database?.close();
  });

  it('records exactly two clocked retries and terminalizes the third real serialization failure without bytes or READY', async () => {
    const draft = await makeMediaDraft(database, ['PDF']);
    const reserved = await reservePdf(draft);
    let now = new Date();
    const effects = new TypeOrmMediaFileEffectsFactory(
      database.source,
      new ExactIngress(MDI003_PDF_FIXTURE.bytes),
      () => now,
    );
    const enqueued = await effects.enqueueReservedFile({
      generationId: reserved.reference.generationId,
      sessionId: reserved.sessionId,
      initialIntentId: reserved.initialIntentId,
      kind: 'PDF',
      body: Readable.from([MDI003_PDF_FIXTURE.bytes]),
    });
    expect(enqueued.kind).toBe('ENQUEUED');
    if (enqueued.kind !== 'ENQUEUED') throw new Error('Expected an ALLOCATE receipt.');
    await expect(effects.consume(enqueued.receipt)).resolves.toMatchObject({ kind: 'COMPLETED' });
    await installSerializationControl(reserved.reference.generationId);
    try {
      for (const expected of [
        { attempt: 2, delay: 5_000 },
        { attempt: 3, delay: 10_000 },
      ]) {
        const pending = await stageActivationState(reserved.reference.generationId, 'WRITE');
        const receipt = await effects.recover({
          generationId: reserved.reference.generationId,
          stage: 'WRITE',
        });
        expect(receipt).toMatchObject({
          kind: 'RECOVERED',
          receipt: { attempt: expected.attempt - 1 },
        });
        if (receipt.kind !== 'RECOVERED') throw new Error('Expected a due WRITE receipt.');
        await expectRenewedAuthority(pending, receipt.receipt);
        const retryAt = new Date(now.getTime() + expected.delay);
        await expect(effects.consume(receipt.receipt)).resolves.toMatchObject({
          kind: 'RETRY_SCHEDULED',
          retryAt,
        });
        expect(await outbox(reserved.reference.generationId)).toMatchObject({
          attempt: expected.attempt,
          fence_token: String(receipt.receipt.fenceToken + 1),
          retry_at: retryAt,
          status: 'PENDING',
        });
        now = retryAt;
      }
      const pending = await stageActivationState(reserved.reference.generationId, 'WRITE');
      const third = await effects.recover({
        generationId: reserved.reference.generationId,
        stage: 'WRITE',
      });
      expect(third).toMatchObject({ kind: 'RECOVERED', receipt: { attempt: 3 } });
      if (third.kind !== 'RECOVERED') throw new Error('Expected third WRITE receipt.');
      await expectRenewedAuthority(pending, third.receipt);
      await expect(effects.consume(third.receipt)).resolves.toMatchObject({ kind: 'TERMINAL' });
      expect(await outbox(reserved.reference.generationId)).toMatchObject({
        attempt: 3,
        fence_token: String(third.receipt.fenceToken),
        status: 'TERMINAL',
      });
      await expect(terminalOutcome(reserved.reference.generationId, 'WRITE')).resolves.toEqual({
        fence_state: 'FAILED',
        intent_state: 'FAILED',
        live_outbox: 0,
        operation_state: 'TERMINAL',
        outbox_reason: 'RETRY_EXHAUSTED',
        outbox_status: 'TERMINAL',
        receipt_reason: 'RETRY_EXHAUSTED',
        receipt_status: 'TERMINAL',
      });
      await expect(
        effects.recover({ generationId: reserved.reference.generationId, stage: 'WRITE' }),
      ).resolves.toMatchObject({ kind: 'TERMINAL' });
      await expect(noEffect(reserved.reference.generationId)).resolves.toEqual({
        bytes: 0,
        ready: 'PENDING',
      });
    } finally {
      await removeSerializationControl();
    }
  });

  it('recovers one naturally due scheduled WRITE retry with its advanced receipt and one byte effect', async () => {
    const draft = await makeMediaDraft(database, ['PDF']);
    const reserved = await reservePdf(draft);
    const holderA = new TypeOrmMediaFileEffectsFactory(
      database.source,
      new ExactIngress(MDI003_PDF_FIXTURE.bytes),
    );
    const holderB = new TypeOrmMediaFileEffectsFactory(
      database.observer,
      new ExactIngress(MDI003_PDF_FIXTURE.bytes),
    );
    const enqueued = await holderA.enqueueReservedFile({
      generationId: reserved.reference.generationId,
      sessionId: reserved.sessionId,
      initialIntentId: reserved.initialIntentId,
      kind: 'PDF',
      body: Readable.from([MDI003_PDF_FIXTURE.bytes]),
    });
    expect(enqueued.kind).toBe('ENQUEUED');
    if (enqueued.kind !== 'ENQUEUED') throw new Error('Expected an ALLOCATE receipt.');
    await expect(holderA.consume(enqueued.receipt)).resolves.toMatchObject({ kind: 'COMPLETED' });
    const write = await holderA.recover({
      generationId: reserved.reference.generationId,
      stage: 'WRITE',
    });
    expect(write.kind).toBe('RECOVERED');
    if (write.kind !== 'RECOVERED') throw new Error('Expected a current WRITE receipt.');

    await installSerializationControl(reserved.reference.generationId);
    let scheduled: MediaFileEffectsConsumeResult;
    try {
      scheduled = await holderA.consume(write.receipt);
    } finally {
      await removeSerializationControl();
    }
    expect(scheduled).toMatchObject({
      kind: 'RETRY_SCHEDULED',
      receipt: {
        attempt: write.receipt.attempt + 1,
        fenceToken: write.receipt.fenceToken + 1,
        operationKey: write.receipt.operationKey,
      },
    });
    if (scheduled.kind !== 'RETRY_SCHEDULED') throw new Error('Expected a scheduled WRITE retry.');
    expect(await outbox(reserved.reference.generationId)).toMatchObject({
      attempt: scheduled.receipt.attempt,
      fence_token: String(scheduled.receipt.fenceToken),
      status: 'PENDING',
    });
    await expect(noEffect(reserved.reference.generationId)).resolves.toEqual({
      bytes: 0,
      ready: 'PENDING',
    });
    const pending = await stageActivationState(reserved.reference.generationId, 'WRITE');
    expect(pending.receipt_id).toBe(scheduled.receipt.receiptId);
    await expect(
      holderB.recover({ generationId: reserved.reference.generationId, stage: 'WRITE' }),
    ).resolves.toEqual({ kind: 'STALE_OR_CONFLICT' });
    await expect(stageActivationState(reserved.reference.generationId, 'WRITE')).resolves.toEqual({
      ...pending,
      measured_at: expect.any(Date),
    });

    await awaitPendingRetryDue(reserved.reference.generationId);
    const recovered = await holderB.recover({
      generationId: reserved.reference.generationId,
      stage: 'WRITE',
    });
    expect(recovered.kind).toBe('RECOVERED');
    if (recovered.kind !== 'RECOVERED') throw new Error('Expected the due retry receipt.');
    await expectRenewedAuthority(pending, recovered.receipt);
    await expect(holderB.consume(recovered.receipt)).resolves.toMatchObject({
      kind: 'COMPLETED',
      receipt: recovered.receipt,
    });
    await expect(noEffect(reserved.reference.generationId)).resolves.toEqual({
      bytes: 1,
      ready: 'PENDING',
    });
    await expect(durableTarget(reserved.reference.generationId)).resolves.toEqual({
      byte_length: String(MDI003_PDF_FIXTURE.byteLength),
      sha256: MDI003_PDF_FIXTURE.sha256,
    });
  });

  it('resubmits an interrupted ALLOCATE only after its natural deadlines with a stable operation identity', async () => {
    const draft = await makeMediaDraft(database, ['PDF']);
    const reserved = await reservePdf(draft);
    const ingress = new CountingIngress(MDI003_PDF_FIXTURE.bytes);
    const holderA = new TypeOrmMediaFileEffectsFactory(database.source, ingress);
    const holderBIngress = new CountingIngress(MDI003_PDF_FIXTURE.bytes);
    const holderB = new TypeOrmMediaFileEffectsFactory(database.observer, holderBIngress);
    const input = {
      generationId: reserved.reference.generationId,
      sessionId: reserved.sessionId,
      initialIntentId: reserved.initialIntentId,
      kind: 'PDF' as const,
    };
    await installAllocateSourceControl(reserved.reference.generationId);
    try {
      await expect(
        holderA.enqueueReservedFile({
          ...input,
          body: Readable.from([MDI003_PDF_FIXTURE.bytes]),
        }),
      ).resolves.toEqual({ kind: 'UNAVAILABLE' });
    } finally {
      await removeAllocateSourceControl();
    }
    expect(ingress.sourceOpenCalls).toBe(1);
    const interrupted = await currentStageReceipt(reserved.reference.generationId, 'ALLOCATE');
    await expect(effectCounts(reserved.reference.generationId)).resolves.toEqual({
      bytes: 0,
      outbox: 1,
      source: 0,
    });
    await expect(
      holderB.enqueueReservedFile({
        ...input,
        body: Readable.from([MDI003_PDF_FIXTURE.bytes]),
      }),
    ).resolves.toEqual({ kind: 'STALE_OR_CONFLICT' });
    expect(ingress.sourceOpenCalls).toBe(1);
    expect(holderBIngress.sourceOpenCalls).toBe(0);
    await expect(currentStageReceipt(reserved.reference.generationId, 'ALLOCATE')).resolves.toEqual(
      interrupted,
    );

    await awaitStageAuthorityDue(interrupted, 'ALLOCATE');
    const resumed = await holderB.enqueueReservedFile({
      ...input,
      body: Readable.from([MDI003_PDF_FIXTURE.bytes]),
    });
    expect(resumed).toMatchObject({
      kind: 'ENQUEUED',
      receipt: {
        attempt: interrupted.attempt + 1,
        fenceToken: interrupted.fenceToken + 1,
        operationKey: interrupted.operationKey,
      },
    });
    if (resumed.kind !== 'ENQUEUED') throw new Error('Expected a resumed ALLOCATE receipt.');
    expect(resumed.receipt.receiptId).not.toBe(interrupted.receiptId);
    expect(resumed.receipt.outboxId).toBe(interrupted.outboxId);
    expect(ingress.sourceOpenCalls).toBe(1);
    expect(holderBIngress.sourceOpenCalls).toBe(1);
    await expect(effectCounts(reserved.reference.generationId)).resolves.toEqual({
      bytes: 0,
      outbox: 1,
      source: 1,
    });
  });

  it('recovers an exhausted interrupted ALLOCATE as terminal without reopening ingress', async () => {
    const draft = await makeMediaDraft(database, ['PDF']);
    const reserved = await reservePdf(draft);
    const generationId = reserved.reference.generationId;
    const ingress = new CountingIngress(MDI003_PDF_FIXTURE.bytes);
    const effects = new TypeOrmMediaFileEffectsFactory(database.source, ingress);
    const workerIngress = new CountingIngress(MDI003_PDF_FIXTURE.bytes);
    const worker = new TypeOrmMediaFileEffectsFactory(database.observer, workerIngress);
    const input = {
      generationId,
      sessionId: reserved.sessionId,
      initialIntentId: reserved.initialIntentId,
      kind: 'PDF' as const,
    };
    const recovery = { generationId, stage: 'ALLOCATE' as const };
    let prior: MediaFileEffectsDispatchReceipt | undefined;
    await installAllocateSourceControl(generationId);
    try {
      for (const attempt of [1, 2, 3]) {
        const holder = attempt === 1 ? effects : worker;
        await expect(
          holder.enqueueReservedFile({ ...input, body: Readable.from([MDI003_PDF_FIXTURE.bytes]) }),
        ).resolves.toEqual({ kind: 'UNAVAILABLE' });
        const receipt = await currentStageReceipt(generationId, 'ALLOCATE');
        expect(receipt.attempt).toBe(attempt);
        if (prior !== undefined) {
          expect(receipt.operationKey).toBe(prior.operationKey);
          expect(receipt.outboxId).toBe(prior.outboxId);
          expect(receipt.receiptId).not.toBe(prior.receiptId);
          expect(receipt.fenceToken).toBe(prior.fenceToken + 1);
        }
        prior = receipt;
        await expect(effectCounts(generationId)).resolves.toEqual({
          bytes: 0,
          outbox: 1,
          source: 0,
        });
        await awaitStageAuthorityDue(receipt, 'ALLOCATE');
        if (attempt < 3)
          await expect(worker.recover(recovery)).resolves.toEqual({ kind: 'STALE_OR_CONFLICT' });
      }
    } finally {
      await removeAllocateSourceControl();
    }
    expect(ingress.sourceOpenCalls).toBe(1);
    expect(workerIngress.sourceOpenCalls).toBe(2);
    await expect(worker.recover(recovery)).resolves.toEqual({ kind: 'TERMINAL', receipt: prior });
    await expect(terminalOutcome(generationId, 'ALLOCATE')).resolves.toEqual({
      fence_state: 'FAILED',
      intent_state: 'FAILED',
      live_outbox: 0,
      operation_state: 'TERMINAL',
      outbox_reason: 'RETRY_EXHAUSTED',
      outbox_status: 'TERMINAL',
      receipt_reason: 'RETRY_EXHAUSTED',
      receipt_status: 'TERMINAL',
    });
    const freshIngress = new CountingIngress(MDI003_PDF_FIXTURE.bytes);
    const fresh = new TypeOrmMediaFileEffectsFactory(database.observer, freshIngress);
    const body = Readable.from([MDI003_PDF_FIXTURE.bytes]);
    const read = jest.spyOn(body, '_read');
    await expect(fresh.enqueueReservedFile({ ...input, body })).resolves.toEqual({
      kind: 'STALE_OR_CONFLICT',
    });
    expect(read).not.toHaveBeenCalled();
    expect(freshIngress.reserveCalls).toBe(0);
    expect(freshIngress.sourceOpenCalls).toBe(0);
    await expect(fresh.recover(recovery)).resolves.toEqual({ kind: 'TERMINAL', receipt: prior });
    await expect(effectTerminalCounts(generationId)).resolves.toEqual({
      allocate_receipts: 3,
      bytes: 0,
      runnable: 0,
      source: 0,
      successors: 0,
    });
    await expect(noEffect(generationId)).resolves.toEqual({ bytes: 0, ready: 'PENDING' });
  });

  it('renews a near-expiry pending ALLOCATE lease on its same attempt after the retry is due', async () => {
    const draft = await makeMediaDraft(database, ['PDF']);
    const reserved = await reservePdf(draft);
    const generationId = reserved.reference.generationId;
    const ingress = new BusyOnceIngress(MDI003_PDF_FIXTURE.bytes);
    let now = new Date();
    const effects = new TypeOrmMediaFileEffectsFactory(database.source, ingress, () => now);
    const enqueue = () =>
      effects.enqueueReservedFile({
        generationId,
        sessionId: reserved.sessionId,
        initialIntentId: reserved.initialIntentId,
        kind: 'PDF',
        body: Readable.from([MDI003_PDF_FIXTURE.bytes]),
      });
    await expect(enqueue()).resolves.toEqual({ kind: 'UNAVAILABLE' });
    expect(ingress.reserveCalls).toBe(0);
    const pending = await stageActivationState(generationId, 'ALLOCATE');
    expect(pending.status).toBe('PENDING');
    expect(pending.attempt).toBe(2);
    expect(pending.retry_at?.getTime()).toBeGreaterThan(now.getTime());
    await expect(enqueue()).resolves.toEqual({ kind: 'STALE_OR_CONFLICT' });
    expect(ingress.reserveCalls).toBe(0);
    await expect(stageActivationState(generationId, 'ALLOCATE')).resolves.toEqual({
      ...pending,
      measured_at: expect.any(Date),
    });

    const nearExpiry = await awaitNearPendingFenceExpiry(generationId, 'ALLOCATE');
    now = nearExpiry.measured_at;
    const resumed = await enqueue();
    expect(resumed.kind).toBe('ENQUEUED');
    if (resumed.kind !== 'ENQUEUED') throw new Error('Expected a resumed ALLOCATE receipt.');
    await expectRenewedAuthority(nearExpiry, resumed.receipt);
    expect(ingress.sourceOpenCalls).toBe(1);
    await expect(effects.consume(resumed.receipt)).resolves.toMatchObject({ kind: 'COMPLETED' });
    await expect(effectCounts(generationId)).resolves.toEqual({ bytes: 0, outbox: 2, source: 1 });
  });

  it('renews near-expiry pending WRITE and FINALIZE leases on their current receipts', async () => {
    const draft = await makeMediaDraft(database, ['PDF']);
    const reserved = await reservePdf(draft);
    const generationId = reserved.reference.generationId;
    const effects = new TypeOrmMediaFileEffectsFactory(
      database.source,
      new ExactIngress(MDI003_PDF_FIXTURE.bytes),
    );
    const enqueued = await effects.enqueueReservedFile({
      generationId,
      sessionId: reserved.sessionId,
      initialIntentId: reserved.initialIntentId,
      kind: 'PDF',
      body: Readable.from([MDI003_PDF_FIXTURE.bytes]),
    });
    if (enqueued.kind !== 'ENQUEUED') throw new Error('Expected an ALLOCATE receipt.');
    await expect(effects.consume(enqueued.receipt)).resolves.toMatchObject({ kind: 'COMPLETED' });
    const worker = new TypeOrmMediaFileEffectsFactory(
      database.observer,
      new ExactIngress(MDI003_PDF_FIXTURE.bytes),
    );
    for (const stage of ['WRITE', 'FINALIZE'] as const) {
      const nearExpiry = await awaitNearPendingFenceExpiry(generationId, stage);
      const recovered = await worker.recover({ generationId, stage });
      expect(recovered.kind).toBe('RECOVERED');
      if (recovered.kind !== 'RECOVERED') throw new Error(`Expected the pending ${stage} receipt.`);
      await expectRenewedAuthority(nearExpiry, recovered.receipt);
      const completed = await worker.consume(recovered.receipt);
      expect(completed).toMatchObject(
        stage === 'FINALIZE'
          ? { kind: 'COMPLETED', ready: { kind: 'RECORDED', reference: reserved.reference } }
          : { kind: 'COMPLETED' },
      );
    }
    await expect(finalizeFactCount(generationId)).resolves.toBe(1);
    await expect(noEffect(generationId)).resolves.toEqual({ bytes: 1, ready: 'READY' });
  });

  it('rejects an expired ordinary WRITE holder before bytes while the reissued current holder writes once', async () => {
    const draft = await makeMediaDraft(database, ['PDF']);
    const reserved = await reservePdf(draft);
    const holderA = new TypeOrmMediaFileEffectsFactory(
      database.source,
      new ExactIngress(MDI003_PDF_FIXTURE.bytes),
    );
    const holderB = new TypeOrmMediaFileEffectsFactory(
      database.observer,
      new ExactIngress(MDI003_PDF_FIXTURE.bytes),
    );
    const enqueued = await holderA.enqueueReservedFile({
      generationId: reserved.reference.generationId,
      sessionId: reserved.sessionId,
      initialIntentId: reserved.initialIntentId,
      kind: 'PDF',
      body: Readable.from([MDI003_PDF_FIXTURE.bytes]),
    });
    expect(enqueued.kind).toBe('ENQUEUED');
    if (enqueued.kind !== 'ENQUEUED') throw new Error('Expected ALLOCATE receipt.');
    await expect(holderA.consume(enqueued.receipt)).resolves.toMatchObject({ kind: 'COMPLETED' });
    const old = await holderA.recover({
      generationId: reserved.reference.generationId,
      stage: 'WRITE',
    });
    expect(old).toMatchObject({ kind: 'RECOVERED' });
    if (old.kind !== 'RECOVERED') throw new Error('Expected first WRITE receipt.');
    await awaitWriteAuthorityDue(old.receipt);
    const current = await holderB.recover({
      generationId: reserved.reference.generationId,
      stage: 'WRITE',
    });
    expect(current).toMatchObject({
      kind: 'RECOVERED',
      receipt: { attempt: old.receipt.attempt, fenceToken: old.receipt.fenceToken + 1 },
    });
    if (current.kind !== 'RECOVERED') throw new Error('Expected reissued current WRITE receipt.');
    const retainedDeliveryWithCurrentLineage = {
      ...old.receipt,
      attempt: current.receipt.attempt,
      fenceToken: current.receipt.fenceToken,
    };
    await expect(holderA.consume(retainedDeliveryWithCurrentLineage)).resolves.toEqual({
      kind: 'STALE_OR_CONFLICT',
    });
    await expect(noEffect(reserved.reference.generationId)).resolves.toEqual({
      bytes: 0,
      ready: 'PENDING',
    });
    await expect(holderA.consume(old.receipt)).resolves.toEqual({ kind: 'STALE_OR_CONFLICT' });
    await expect(noEffect(reserved.reference.generationId)).resolves.toEqual({
      bytes: 0,
      ready: 'PENDING',
    });
    await expect(holderB.consume(current.receipt)).resolves.toMatchObject({ kind: 'COMPLETED' });
    await expect(noEffect(reserved.reference.generationId)).resolves.toEqual({
      bytes: 1,
      ready: 'PENDING',
    });
    await expect(durableTarget(reserved.reference.generationId)).resolves.toEqual({
      byte_length: String(MDI003_PDF_FIXTURE.byteLength),
      sha256: MDI003_PDF_FIXTURE.sha256,
    });
  });

  it('does not open ingress or create source/outbox/bytes when the MDI-001 reservation identity is invalid', async () => {
    const draft = await makeMediaDraft(database, ['PDF']);
    const reserved = await reservePdf(draft);
    const ingress = new CountingIngress(MDI003_PDF_FIXTURE.bytes);
    const effects = new TypeOrmMediaFileEffectsFactory(database.source, ingress);

    await expect(
      effects.enqueueReservedFile({
        generationId: reserved.reference.generationId,
        sessionId: reserved.sessionId,
        initialIntentId: randomUUID(),
        kind: 'PDF',
        body: Readable.from([MDI003_PDF_FIXTURE.bytes]),
      }),
    ).resolves.toEqual({ kind: 'STALE_OR_CONFLICT' });

    expect(ingress.reserveCalls).toBe(0);
    await expect(effectCounts(reserved.reference.generationId)).resolves.toEqual({
      bytes: 0,
      outbox: 0,
      source: 0,
    });
    await expect(noEffect(reserved.reference.generationId)).resolves.toEqual({
      bytes: 0,
      ready: 'PENDING',
    });
  });

  it('commits ALLOCATE control-plane intent before opening ingress and leaves no durable effect when that commit fails', async () => {
    const draft = await makeMediaDraft(database, ['PDF']);
    const reserved = await reservePdf(draft);
    const ingress = new CountingIngress(MDI003_PDF_FIXTURE.bytes);
    const effects = new TypeOrmMediaFileEffectsFactory(database.source, ingress);
    await installAllocateOutboxControl(reserved.reference.generationId);
    try {
      await expect(
        effects.enqueueReservedFile({
          generationId: reserved.reference.generationId,
          sessionId: reserved.sessionId,
          initialIntentId: reserved.initialIntentId,
          kind: 'PDF',
          body: Readable.from([MDI003_PDF_FIXTURE.bytes]),
        }),
      ).resolves.toEqual({ kind: 'UNAVAILABLE' });
    } finally {
      await removeAllocateOutboxControl();
    }

    expect(ingress.reserveCalls).toBe(0);
    expect(ingress.validateCalls).toBe(0);
    expect(ingress.sourceOpenCalls).toBe(0);
    await expect(allocateArtifactCounts(reserved.reference.generationId)).resolves.toEqual({
      bytes: 0,
      operation: 0,
      outbox: 0,
      receipt: 0,
      source: 0,
    });
    await expect(noEffect(reserved.reference.generationId)).resolves.toEqual({
      bytes: 0,
      ready: 'PENDING',
    });
  });

  it('terminalizes the one admitted ALLOCATE receipt when the private adapter is unavailable', async () => {
    const draft = await makeMediaDraft(database, ['PDF']);
    const reserved = await reservePdf(draft);
    const ingress = new UnavailableIngress();
    const effects = new TypeOrmMediaFileEffectsFactory(database.source, ingress);

    await expect(
      effects.enqueueReservedFile({
        generationId: reserved.reference.generationId,
        sessionId: reserved.sessionId,
        initialIntentId: reserved.initialIntentId,
        kind: 'PDF',
        body: Readable.from([MDI003_PDF_FIXTURE.bytes]),
      }),
    ).resolves.toEqual({ kind: 'UNAVAILABLE' });

    expect(ingress.reserveCalls).toBe(1);
    const terminal = await terminalAllocateState(reserved.reference.generationId);
    expect(terminal).toMatchObject({
      operation_state: 'TERMINAL',
      outbox_status: 'TERMINAL',
      receipt_status: 'TERMINAL',
    });
    await expect(terminalOutcome(reserved.reference.generationId, 'ALLOCATE')).resolves.toEqual({
      fence_state: 'FAILED',
      intent_state: 'FAILED',
      live_outbox: 0,
      operation_state: 'TERMINAL',
      outbox_reason: 'CAPABILITY_UNAVAILABLE',
      outbox_status: 'TERMINAL',
      receipt_reason: 'CAPABILITY_UNAVAILABLE',
      receipt_status: 'TERMINAL',
    });
    expect(terminal.outbox_operation_id).toBe(terminal.operation_id);
    expect(terminal.receipt_outbox_id).toBe(terminal.outbox_id);
    expect(terminal.outbox_operation_key).toBe(terminal.operation_key);
    expect(terminal.receipt_operation_key).toBe(terminal.operation_key);
    const recovered = await effects.recover({
      generationId: reserved.reference.generationId,
      stage: 'ALLOCATE',
    });
    expect(recovered).toMatchObject({
      kind: 'TERMINAL',
      receipt: {
        generationId: reserved.reference.generationId,
        outboxId: terminal.outbox_id,
        receiptId: terminal.receipt_id,
        operationKey: terminal.operation_key,
        stage: 'ALLOCATE',
      },
    });
    await expect(effectTerminalCounts(reserved.reference.generationId)).resolves.toEqual({
      allocate_receipts: 1,
      bytes: 0,
      runnable: 0,
      source: 0,
      successors: 0,
    });
    await expect(noEffect(reserved.reference.generationId)).resolves.toEqual({
      bytes: 0,
      ready: 'PENDING',
    });
  });

  it('keeps an exact duplicate at the same durable ALLOCATE receipt, rejects early FINALIZE, and replays its completed acknowledgement', async () => {
    const draft = await makeMediaDraft(database, ['PDF']);
    const reserved = await reservePdf(draft);
    const effects = new TypeOrmMediaFileEffectsFactory(
      database.source,
      new ExactIngress(MDI003_PDF_FIXTURE.bytes),
    );
    const input = {
      generationId: reserved.reference.generationId,
      sessionId: reserved.sessionId,
      initialIntentId: reserved.initialIntentId,
      kind: 'PDF' as const,
      body: Readable.from([MDI003_PDF_FIXTURE.bytes]),
    };
    const initial = await effects.enqueueReservedFile(input);
    expect(initial.kind).toBe('ENQUEUED');
    if (initial.kind !== 'ENQUEUED') throw new Error('Expected ALLOCATE receipt.');
    const duplicate = await effects.enqueueReservedFile({
      ...input,
      body: Readable.from([MDI003_PDF_FIXTURE.bytes]),
    });
    expect(duplicate.kind === 'ENQUEUED' || duplicate.kind === 'REPLAY').toBe(true);
    if (duplicate.kind !== 'ENQUEUED' && duplicate.kind !== 'REPLAY')
      throw new Error('Expected exact duplicate receipt.');
    expect(duplicate.receipt).toEqual(initial.receipt);
    await expect(
      effects.recover({ generationId: reserved.reference.generationId, stage: 'FINALIZE' }),
    ).resolves.toEqual({
      kind: 'STALE_OR_CONFLICT',
    });
    await expect(effects.consume(initial.receipt)).resolves.toMatchObject({ kind: 'COMPLETED' });
    const write = await effects.recover({
      generationId: reserved.reference.generationId,
      stage: 'WRITE',
    });
    expect(write.kind).toBe('RECOVERED');
    if (write.kind !== 'RECOVERED') throw new Error('Expected WRITE receipt.');
    await expect(effects.consume(write.receipt)).resolves.toMatchObject({ kind: 'COMPLETED' });
    const finalize = await effects.recover({
      generationId: reserved.reference.generationId,
      stage: 'FINALIZE',
    });
    expect(finalize.kind).toBe('RECOVERED');
    if (finalize.kind !== 'RECOVERED') throw new Error('Expected FINALIZE receipt.');
    await expect(effects.consume(finalize.receipt)).resolves.toMatchObject({
      kind: 'COMPLETED',
      receipt: finalize.receipt,
    });
    await expect(runtimeOf(effects).acknowledgeReady(finalize.receipt)).resolves.toBe(true);
    await expect(
      effects.recover({ generationId: reserved.reference.generationId, stage: 'FINALIZE' }),
    ).resolves.toEqual({ kind: 'TERMINAL', receipt: finalize.receipt });
    await expect(effects.consume(finalize.receipt)).resolves.toEqual({
      kind: 'COMPLETED',
      receipt: finalize.receipt,
    });
    await expect(noEffect(reserved.reference.generationId)).resolves.toEqual({
      bytes: 1,
      ready: 'READY',
    });
    await expect(finalizeFactCount(reserved.reference.generationId)).resolves.toBe(1);
    await expect(completedFinalizeReceiptCount(reserved.reference.generationId)).resolves.toBe(1);
    await expect(unfinishedOutboxCount(reserved.reference.generationId)).resolves.toBe(0);
  });

  it('replays the one durable FINALIZE receipt after interruption before recordReady acknowledgement', async () => {
    const draft = await makeMediaDraft(database, ['PDF']);
    const reserved = await reservePdf(draft);
    const firstProcess = new TypeOrmMediaFileEffectsFactory(
      database.source,
      new ExactIngress(MDI003_PDF_FIXTURE.bytes),
    );
    const enqueued = await firstProcess.enqueueReservedFile({
      generationId: reserved.reference.generationId,
      sessionId: reserved.sessionId,
      initialIntentId: reserved.initialIntentId,
      kind: 'PDF',
      body: Readable.from([MDI003_PDF_FIXTURE.bytes]),
    });
    expect(enqueued.kind).toBe('ENQUEUED');
    if (enqueued.kind !== 'ENQUEUED') throw new Error('Expected ALLOCATE receipt.');
    await expect(firstProcess.consume(enqueued.receipt)).resolves.toMatchObject({
      kind: 'COMPLETED',
    });
    const write = await firstProcess.recover({
      generationId: reserved.reference.generationId,
      stage: 'WRITE',
    });
    expect(write.kind).toBe('RECOVERED');
    if (write.kind !== 'RECOVERED') throw new Error('Expected WRITE receipt.');
    await expect(firstProcess.consume(write.receipt)).resolves.toMatchObject({ kind: 'COMPLETED' });
    const finalize = await firstProcess.recover({
      generationId: reserved.reference.generationId,
      stage: 'FINALIZE',
    });
    expect(finalize.kind).toBe('RECOVERED');
    if (finalize.kind !== 'RECOVERED') throw new Error('Expected FINALIZE receipt.');

    // This uses the real PostgreSQL effect boundary and stops only before its real recorder call;
    // no receipt, READY state, or byte effect is seeded by the test.
    await expect(
      runtimeOf(firstProcess).consumeWithoutReady(finalize.receipt),
    ).resolves.toMatchObject({
      kind: 'FINALIZE_COMMITTED',
    });
    await expect(noEffect(reserved.reference.generationId)).resolves.toEqual({
      bytes: 1,
      ready: 'PENDING',
    });

    const resumedProcess = new TypeOrmMediaFileEffectsFactory(
      database.source,
      new ExactIngress(MDI003_PDF_FIXTURE.bytes),
    );
    const recovered = await resumedProcess.recover({
      generationId: reserved.reference.generationId,
      stage: 'FINALIZE',
    });
    expect(recovered).toMatchObject({ kind: 'RECOVERED', receipt: finalize.receipt });
    if (recovered.kind !== 'RECOVERED')
      throw new Error('Expected same FINALIZE receipt after restart.');
    await expect(resumedProcess.consume(recovered.receipt)).resolves.toMatchObject({
      kind: 'COMPLETED',
      ready: { kind: 'RECORDED' },
    });
    await expect(resumedProcess.consume(recovered.receipt)).resolves.toEqual({
      kind: 'COMPLETED',
      receipt: recovered.receipt,
    });
    await expect(noEffect(reserved.reference.generationId)).resolves.toEqual({
      bytes: 1,
      ready: 'READY',
    });
    await expect(finalizeFactCount(reserved.reference.generationId)).resolves.toBe(1);
  });

  it.each(['sequential', 'overlapping'] as const)(
    'replays a committed recordReady after restart before local acknowledgement without another FINALIZE fact (%s recovery)',
    async (mode) => {
      const draft = await makeMediaDraft(database, ['PDF']);
      const reserved = await reservePdf(draft);
      const firstProcess = new TypeOrmMediaFileEffectsFactory(
        database.source,
        new ExactIngress(MDI003_PDF_FIXTURE.bytes),
      );
      const enqueued = await firstProcess.enqueueReservedFile({
        generationId: reserved.reference.generationId,
        sessionId: reserved.sessionId,
        initialIntentId: reserved.initialIntentId,
        kind: 'PDF',
        body: Readable.from([MDI003_PDF_FIXTURE.bytes]),
      });
      expect(enqueued.kind).toBe('ENQUEUED');
      if (enqueued.kind !== 'ENQUEUED') throw new Error('Expected ALLOCATE receipt.');
      await expect(firstProcess.consume(enqueued.receipt)).resolves.toMatchObject({
        kind: 'COMPLETED',
      });
      const write = await firstProcess.recover({
        generationId: reserved.reference.generationId,
        stage: 'WRITE',
      });
      expect(write.kind).toBe('RECOVERED');
      if (write.kind !== 'RECOVERED') throw new Error('Expected WRITE receipt.');
      await expect(firstProcess.consume(write.receipt)).resolves.toMatchObject({
        kind: 'COMPLETED',
      });
      const finalize = await firstProcess.recover({
        generationId: reserved.reference.generationId,
        stage: 'FINALIZE',
      });
      expect(finalize.kind).toBe('RECOVERED');
      if (finalize.kind !== 'RECOVERED') throw new Error('Expected FINALIZE receipt.');

      const proof = await runtimeOf(firstProcess).consumeWithoutReady(finalize.receipt);
      expect(proof.kind).toBe('FINALIZE_COMMITTED');
      if (proof.kind !== 'FINALIZE_COMMITTED')
        throw new Error('Expected committed FINALIZE proof.');
      const recorder = new TypeOrmMediaImmutableContentFactory(database.source);
      await expect(
        recorder.recordReady({
          generationId: reserved.reference.generationId,
          finalizeReceiptId: proof.finalizeReceiptId,
        }),
      ).resolves.toEqual({ kind: 'RECORDED', reference: reserved.reference });

      const resumedProcess = new TypeOrmMediaFileEffectsFactory(
        database.observer,
        new ExactIngress(MDI003_PDF_FIXTURE.bytes),
      );
      const recovery = {
        generationId: reserved.reference.generationId,
        stage: 'FINALIZE' as const,
      };
      if (mode === 'overlapping') {
        await expect(unfinishedOutboxCount(recovery.generationId)).resolves.toBe(1);
        const [recovered, acknowledged] = await Promise.all([
          resumedProcess.recover(recovery),
          runtimeOf(firstProcess).acknowledgeReady(finalize.receipt),
        ]);
        expect(acknowledged).toBe(true);
        expect(['RECOVERED', 'TERMINAL']).toContain(recovered.kind);
        expect(recovered).toEqual({ kind: recovered.kind, receipt: finalize.receipt });
        await expect(runtimeOf(resumedProcess).acknowledgeReady(finalize.receipt)).resolves.toBe(
          true,
        );
        await expect(resumedProcess.recover(recovery)).resolves.toEqual({
          kind: 'TERMINAL',
          receipt: finalize.receipt,
        });
      } else {
        const recovered = await resumedProcess.recover(recovery);
        expect(recovered).toEqual({ kind: 'RECOVERED', receipt: finalize.receipt });
        if (recovered.kind !== 'RECOVERED')
          throw new Error('Expected exact post-recorder receipt.');
        await expect(resumedProcess.consume(recovered.receipt)).resolves.toEqual({
          kind: 'COMPLETED',
          ready: { kind: 'REPLAY', reference: reserved.reference },
          receipt: finalize.receipt,
        });
      }
      await expect(finalizeFactCount(reserved.reference.generationId)).resolves.toBe(1);
      await expect(completedFinalizeReceiptCount(reserved.reference.generationId)).resolves.toBe(1);
      await expect(unfinishedOutboxCount(recovery.generationId)).resolves.toBe(0);
      await expect(noEffect(reserved.reference.generationId)).resolves.toEqual({
        bytes: 1,
        ready: 'READY',
      });
    },
  );

  it('reissues an expired FINALIZE authority before recordReady and only the current receipt produces one fact', async () => {
    const draft = await makeMediaDraft(database, ['PDF']);
    const reserved = await reservePdf(draft);
    const holderA = new TypeOrmMediaFileEffectsFactory(
      database.source,
      new ExactIngress(MDI003_PDF_FIXTURE.bytes),
    );
    const holderB = new TypeOrmMediaFileEffectsFactory(
      database.observer,
      new ExactIngress(MDI003_PDF_FIXTURE.bytes),
    );
    const enqueued = await holderA.enqueueReservedFile({
      generationId: reserved.reference.generationId,
      sessionId: reserved.sessionId,
      initialIntentId: reserved.initialIntentId,
      kind: 'PDF',
      body: Readable.from([MDI003_PDF_FIXTURE.bytes]),
    });
    expect(enqueued.kind).toBe('ENQUEUED');
    if (enqueued.kind !== 'ENQUEUED') throw new Error('Expected ALLOCATE receipt.');
    await expect(holderA.consume(enqueued.receipt)).resolves.toMatchObject({ kind: 'COMPLETED' });
    const write = await holderA.recover({
      generationId: reserved.reference.generationId,
      stage: 'WRITE',
    });
    expect(write.kind).toBe('RECOVERED');
    if (write.kind !== 'RECOVERED') throw new Error('Expected WRITE receipt.');
    await expect(holderA.consume(write.receipt)).resolves.toMatchObject({ kind: 'COMPLETED' });
    const old = await holderA.recover({
      generationId: reserved.reference.generationId,
      stage: 'FINALIZE',
    });
    expect(old.kind).toBe('RECOVERED');
    if (old.kind !== 'RECOVERED') throw new Error('Expected initial FINALIZE receipt.');
    await awaitStageAuthorityDue(old.receipt, 'FINALIZE');
    const current = await holderB.recover({
      generationId: reserved.reference.generationId,
      stage: 'FINALIZE',
    });
    expect(current).toMatchObject({
      kind: 'RECOVERED',
      receipt: {
        attempt: old.receipt.attempt,
        fenceToken: old.receipt.fenceToken + 1,
        operationKey: old.receipt.operationKey,
      },
    });
    if (current.kind !== 'RECOVERED') throw new Error('Expected current FINALIZE receipt.');
    await expect(holderA.consume(old.receipt)).resolves.toEqual({ kind: 'STALE_OR_CONFLICT' });
    await expect(finalizeFactCount(reserved.reference.generationId)).resolves.toBe(0);
    await expect(noEffect(reserved.reference.generationId)).resolves.toEqual({
      bytes: 1,
      ready: 'PENDING',
    });
    await expect(holderB.consume(current.receipt)).resolves.toMatchObject({
      kind: 'COMPLETED',
      ready: { kind: 'RECORDED', reference: reserved.reference },
    });
    await expect(finalizeFactCount(reserved.reference.generationId)).resolves.toBe(1);
  });

  it('records TARGET_ABSENT for ordinary WRITE recovery and replays that exact current target', async () => {
    const draft = await makeMediaDraft(database, ['PDF']);
    const reserved = await reservePdf(draft);
    const effects = new TypeOrmMediaFileEffectsFactory(
      database.source,
      new ExactIngress(MDI003_PDF_FIXTURE.bytes),
    );
    const enqueued = await effects.enqueueReservedFile({
      generationId: reserved.reference.generationId,
      sessionId: reserved.sessionId,
      initialIntentId: reserved.initialIntentId,
      kind: 'PDF',
      body: Readable.from([MDI003_PDF_FIXTURE.bytes]),
    });
    expect(enqueued.kind).toBe('ENQUEUED');
    if (enqueued.kind !== 'ENQUEUED') throw new Error('Expected ALLOCATE receipt.');
    await expect(effects.consume(enqueued.receipt)).resolves.toMatchObject({ kind: 'COMPLETED' });
    const write = await effects.recover({
      generationId: reserved.reference.generationId,
      stage: 'WRITE',
    });
    expect(write.kind).toBe('RECOVERED');
    if (write.kind !== 'RECOVERED') throw new Error('Expected recoverable WRITE receipt.');
    await expect(recoveryProbeOutcome(reserved.reference.generationId, 'WRITE')).resolves.toBe(
      'TARGET_ABSENT',
    );
    await expect(noEffect(reserved.reference.generationId)).resolves.toEqual({
      bytes: 0,
      ready: 'PENDING',
    });
    await expect(effects.consume(write.receipt)).resolves.toMatchObject({ kind: 'COMPLETED' });
  });

  it('terminalizes unavailable durable source with its distinct probe and terminal reason', async () => {
    const draft = await makeMediaDraft(database, ['PDF']);
    const reserved = await reservePdf(draft);
    const effects = new TypeOrmMediaFileEffectsFactory(
      database.source,
      new ExactIngress(MDI003_PDF_FIXTURE.bytes),
    );
    const enqueued = await effects.enqueueReservedFile({
      generationId: reserved.reference.generationId,
      sessionId: reserved.sessionId,
      initialIntentId: reserved.initialIntentId,
      kind: 'PDF',
      body: Readable.from([MDI003_PDF_FIXTURE.bytes]),
    });
    expect(enqueued.kind).toBe('ENQUEUED');
    if (enqueued.kind !== 'ENQUEUED') throw new Error('Expected ALLOCATE receipt.');
    await expect(effects.consume(enqueued.receipt)).resolves.toMatchObject({ kind: 'COMPLETED' });
    await database.observer.query(
      `DELETE FROM ${database.schema}.media_file_effect_sources WHERE generation_id=$1`,
      [reserved.reference.generationId],
    );
    await expect(
      effects.recover({ generationId: reserved.reference.generationId, stage: 'WRITE' }),
    ).resolves.toMatchObject({ kind: 'TERMINAL' });
    await expect(recoveryProbeOutcome(reserved.reference.generationId, 'WRITE')).resolves.toBe(
      'SOURCE_UNAVAILABLE',
    );
    await expect(terminalOutcome(reserved.reference.generationId, 'WRITE')).resolves.toEqual({
      fence_state: 'FAILED',
      intent_state: 'FAILED',
      live_outbox: 0,
      operation_state: 'TERMINAL',
      outbox_reason: 'SOURCE_UNAVAILABLE',
      outbox_status: 'TERMINAL',
      receipt_reason: 'SOURCE_UNAVAILABLE',
      receipt_status: 'TERMINAL',
    });
    await expect(noEffect(reserved.reference.generationId)).resolves.toEqual({
      bytes: 0,
      ready: 'PENDING',
    });
  });

  it('records uncertainty after transient WRITE observation and later recovers the same key once', async () => {
    const draft = await makeMediaDraft(database, ['PDF']);
    const reserved = await reservePdf(draft);
    const holderA = new TypeOrmMediaFileEffectsFactory(
      database.source,
      new ExactIngress(MDI003_PDF_FIXTURE.bytes),
    );
    const holderB = new TypeOrmMediaFileEffectsFactory(
      database.observer,
      new ExactIngress(MDI003_PDF_FIXTURE.bytes),
    );
    const enqueued = await holderA.enqueueReservedFile({
      generationId: reserved.reference.generationId,
      sessionId: reserved.sessionId,
      initialIntentId: reserved.initialIntentId,
      kind: 'PDF',
      body: Readable.from([MDI003_PDF_FIXTURE.bytes]),
    });
    expect(enqueued.kind).toBe('ENQUEUED');
    if (enqueued.kind !== 'ENQUEUED') throw new Error('Expected ALLOCATE receipt.');
    await expect(holderA.consume(enqueued.receipt)).resolves.toMatchObject({ kind: 'COMPLETED' });

    await installProbeObservationControl(reserved.reference.generationId);
    try {
      await expect(
        holderA.recover({ generationId: reserved.reference.generationId, stage: 'WRITE' }),
      ).resolves.toEqual({ kind: 'UNAVAILABLE' });
    } finally {
      await removeProbeObservationControl();
    }

    const uncertainProbes = await recoveryProbeObservations(
      reserved.reference.generationId,
      'WRITE',
    );
    expect(uncertainProbes).toHaveLength(1);
    const uncertain = uncertainProbes[0];
    if (uncertain === undefined) throw new Error('Expected exact uncertain WRITE probe.');
    expect(uncertain.outcome).toBe('UNCERTAINTY');
    await expect(uncertaintyRecoveryState(reserved.reference.generationId)).resolves.toEqual({
      bytes: 0,
      fence_state: 'ACTIVE',
      finalization: 0,
      intent_state: 'PENDING',
      operation_state: 'PENDING',
      outbox_status: 'LEASED',
      ready: 'PENDING',
      receipt_status: 'LEASED',
      terminal_outbox: 0,
    });

    const firstReceipt = await currentStageReceipt(reserved.reference.generationId, 'WRITE');
    expect(firstReceipt).toMatchObject({
      attempt: uncertain.attempt,
      fenceToken: Number(uncertain.fence_token),
      operationKey: uncertain.operation_key,
      outboxId: uncertain.outbox_id,
      receiptId: uncertain.receipt_id,
    });
    await awaitWriteAuthorityDue(firstReceipt);
    const recovered = await holderB.recover({
      generationId: reserved.reference.generationId,
      stage: 'WRITE',
    });
    expect(recovered).toMatchObject({
      kind: 'RECOVERED',
      receipt: {
        attempt: firstReceipt.attempt,
        fenceToken: firstReceipt.fenceToken + 1,
        operationKey: firstReceipt.operationKey,
      },
    });
    if (recovered.kind !== 'RECOVERED') throw new Error('Expected current WRITE receipt.');
    const probes = await recoveryProbeObservations(reserved.reference.generationId, 'WRITE');
    expect(probes).toHaveLength(2);
    expect(probes[1]).toMatchObject({
      attempt: recovered.receipt.attempt,
      fence_token: String(recovered.receipt.fenceToken),
      operation_key: recovered.receipt.operationKey,
      outcome: 'TARGET_ABSENT',
      outbox_id: recovered.receipt.outboxId,
      receipt_id: recovered.receipt.receiptId,
    });
    await expect(holderA.consume(firstReceipt)).resolves.toEqual({ kind: 'STALE_OR_CONFLICT' });
    await expect(holderB.consume(recovered.receipt)).resolves.toMatchObject({ kind: 'COMPLETED' });
    await expect(noEffect(reserved.reference.generationId)).resolves.toEqual({
      bytes: 1,
      ready: 'PENDING',
    });
  });

  async function reservePdf(draft: BindingCourse): Promise<ReservedFile> {
    const result = await database.source.transaction(async (manager) => {
      const admitted = await readAdmittedFixture(manager, database, draft);
      return TypeOrmMediaImmutableContentFactory.withAdmittedTransaction(
        manager,
        admitted,
      ).reserveFile({
        idempotencyKey: randomUUID(),
        kind: 'PDF',
        expectedPresentationVersion: 0,
        expectedSha256: MDI003_PDF_FIXTURE.sha256,
        expectedByteLength: MDI003_PDF_FIXTURE.byteLength,
        expiresAt: new Date(Date.now() + 600_000),
      });
    });
    if (result.kind !== 'CREATED' || result.reference.kind !== 'PDF')
      throw new Error('Expected a PDF reservation.');
    return {
      reference: result.reference,
      sessionId: result.sessionId,
      initialIntentId: result.initialIntentId,
    };
  }

  async function installSerializationControl(generationId: string): Promise<void> {
    const { schema } = database;
    await database.observer
      .query(`CREATE FUNCTION ${schema}.mdi003_test_retry_40001() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.generation_id::text = TG_ARGV[0] THEN
          RAISE EXCEPTION 'MDI-003 test serialization control' USING ERRCODE = '40001';
        END IF;
        RETURN NEW;
      END; $$`);
    await database.observer
      .query(`CREATE TRIGGER mdi003_test_retry_40001 BEFORE INSERT ON ${schema}.media_file_effect_bytes
      FOR EACH ROW EXECUTE FUNCTION ${schema}.mdi003_test_retry_40001('${generationId}')`);
  }

  async function removeSerializationControl(): Promise<void> {
    const { schema } = database;
    await database.observer.query(
      `DROP TRIGGER IF EXISTS mdi003_test_retry_40001 ON ${schema}.media_file_effect_bytes`,
    );
    await database.observer.query(`DROP FUNCTION IF EXISTS ${schema}.mdi003_test_retry_40001()`);
  }

  async function installAllocateSourceControl(generationId: string): Promise<void> {
    const { schema } = database;
    await database.observer.query(
      `CREATE FUNCTION ${schema}.mdi003_test_allocate_source_40001() RETURNS trigger
       LANGUAGE plpgsql AS $$ BEGIN
         IF NEW.generation_id::text = TG_ARGV[0] THEN
           RAISE EXCEPTION 'MDI-003 test ALLOCATE source control' USING ERRCODE = '40001';
         END IF;
         RETURN NEW;
       END; $$`,
    );
    await database.observer.query(
      `CREATE TRIGGER mdi003_test_allocate_source_40001
       BEFORE INSERT ON ${schema}.media_file_effect_sources
       FOR EACH ROW EXECUTE FUNCTION ${schema}.mdi003_test_allocate_source_40001('${generationId}')`,
    );
  }

  async function removeAllocateSourceControl(): Promise<void> {
    const { schema } = database;
    await database.observer.query(
      `DROP TRIGGER IF EXISTS mdi003_test_allocate_source_40001 ON ${schema}.media_file_effect_sources`,
    );
    await database.observer.query(
      `DROP FUNCTION IF EXISTS ${schema}.mdi003_test_allocate_source_40001()`,
    );
  }

  async function installProbeObservationControl(generationId: string): Promise<void> {
    const { schema } = database;
    await database.observer.query(`CREATE FUNCTION ${schema}.mdi003_test_probe_observation_40001()
      RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.generation_id::text = TG_ARGV[0]
          AND OLD.outcome = 'PENDING' AND NEW.outcome = 'TARGET_ABSENT' THEN
          RAISE EXCEPTION 'MDI-003 test probe observation control' USING ERRCODE = '40001';
        END IF;
        RETURN NEW;
      END; $$`);
    await database.observer.query(
      `CREATE TRIGGER mdi003_test_probe_observation_40001
       BEFORE UPDATE ON ${schema}.media_file_effect_recovery_probes
       FOR EACH ROW EXECUTE FUNCTION ${schema}.mdi003_test_probe_observation_40001('${generationId}')`,
    );
  }

  async function removeProbeObservationControl(): Promise<void> {
    const { schema } = database;
    await database.observer.query(
      `DROP TRIGGER IF EXISTS mdi003_test_probe_observation_40001
       ON ${schema}.media_file_effect_recovery_probes`,
    );
    await database.observer.query(
      `DROP FUNCTION IF EXISTS ${schema}.mdi003_test_probe_observation_40001()`,
    );
  }

  async function installAllocateOutboxControl(generationId: string): Promise<void> {
    const { schema } = database;
    await database.observer
      .query(`CREATE FUNCTION ${schema}.mdi003_test_allocate_outbox_40001() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.generation_id::text = TG_ARGV[0] AND NEW.stage = 'ALLOCATE' THEN
          RAISE EXCEPTION 'MDI-003 test ALLOCATE outbox control' USING ERRCODE = '40001';
        END IF;
        RETURN NEW;
      END; $$`);
    await database.observer
      .query(`CREATE TRIGGER mdi003_test_allocate_outbox_40001 BEFORE INSERT ON ${schema}.media_file_effect_outbox
      FOR EACH ROW EXECUTE FUNCTION ${schema}.mdi003_test_allocate_outbox_40001('${generationId}')`);
  }

  async function removeAllocateOutboxControl(): Promise<void> {
    const { schema } = database;
    await database.observer.query(
      `DROP TRIGGER IF EXISTS mdi003_test_allocate_outbox_40001 ON ${schema}.media_file_effect_outbox`,
    );
    await database.observer.query(
      `DROP FUNCTION IF EXISTS ${schema}.mdi003_test_allocate_outbox_40001()`,
    );
  }

  async function outbox(generationId: string): Promise<OutboxState> {
    const rows: readonly OutboxState[] = await database.observer.query(
      `SELECT attempt, fence_token::text, retry_at, status FROM ${database.schema}.media_file_effect_outbox
       WHERE generation_id = $1 AND stage = 'WRITE'`,
      [generationId],
    );
    const row = rows[0];
    if (rows.length !== 1 || row === undefined) throw new Error('Expected one WRITE outbox row.');
    return row;
  }

  function noEffect(generationId: string): Promise<unknown> {
    return database.observer
      .query(
        `SELECT (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_bytes WHERE generation_id = $1) AS bytes,
                (SELECT state FROM ${database.schema}.media_immutable_content WHERE id = $1) AS ready`,
        [generationId],
      )
      .then((rows: readonly unknown[]) => rows[0]);
  }

  function effectCounts(generationId: string): Promise<unknown> {
    return database.observer
      .query(
        `SELECT (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_sources WHERE generation_id = $1) AS source,
                (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_outbox WHERE generation_id = $1) AS outbox,
                (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_bytes WHERE generation_id = $1) AS bytes`,
        [generationId],
      )
      .then((rows: readonly unknown[]) => rows[0]);
  }

  async function terminalAllocateState(generationId: string): Promise<TerminalAllocateState> {
    const rows: readonly TerminalAllocateState[] = await database.observer.query(
      `SELECT operation.id AS operation_id, operation.operation_key, operation.state AS operation_state,
              outbox.id AS outbox_id, outbox.operation_id AS outbox_operation_id,
              outbox.operation_key AS outbox_operation_key, outbox.status AS outbox_status,
              receipt.id AS receipt_id, receipt.outbox_id AS receipt_outbox_id,
              receipt.operation_key AS receipt_operation_key, receipt.status AS receipt_status
       FROM ${database.schema}.media_file_effect_operations operation
       JOIN ${database.schema}.media_file_effect_outbox outbox ON outbox.operation_id = operation.id
       JOIN ${database.schema}.media_file_effect_work_receipts receipt ON receipt.outbox_id = outbox.id
       WHERE operation.generation_id = $1 AND operation.stage = 'ALLOCATE'`,
      [generationId],
    );
    const row = rows[0];
    if (rows.length !== 1 || row === undefined)
      throw new Error('Expected one terminal ALLOCATE receipt.');
    return row;
  }

  async function terminalOutcome(
    generationId: string,
    stage: MediaFileEffectStage,
  ): Promise<TerminalOutcome> {
    const rows: readonly TerminalOutcome[] = await database.observer.query(
      `SELECT operation.state AS operation_state, intent.state AS intent_state, fence.state AS fence_state,
              outbox.status AS outbox_status, outbox.terminal_reason AS outbox_reason,
              receipt.status AS receipt_status, receipt.terminal_reason AS receipt_reason,
              (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_outbox
               WHERE generation_id=$1 AND status IN ('PENDING','LEASED')) AS live_outbox
       FROM ${database.schema}.media_file_effect_operations operation
       JOIN ${database.schema}.media_effect_intents intent
         ON intent.id=operation.intent_id AND intent.generation_id=operation.generation_id
       JOIN ${database.schema}.media_stage_fences fence
         ON fence.generation_id=operation.generation_id AND fence.stage=operation.stage
       JOIN ${database.schema}.media_file_effect_outbox outbox ON outbox.operation_id=operation.id
       JOIN ${database.schema}.media_file_effect_work_receipts receipt
         ON receipt.outbox_id=outbox.id AND receipt.fence_token=outbox.fence_token
           AND receipt.attempt=outbox.attempt
       WHERE operation.generation_id=$1 AND operation.stage=$2`,
      [generationId, stage],
    );
    const row = rows[0];
    if (rows.length !== 1 || row === undefined)
      throw new Error(`Expected one terminal ${stage} durable outcome.`);
    return row;
  }

  function recoveryProbeOutcome(
    generationId: string,
    stage: MediaFileEffectStage,
  ): Promise<string> {
    return database.observer
      .query(
        `SELECT outcome FROM ${database.schema}.media_file_effect_recovery_probes
         WHERE generation_id=$1 AND stage=$2 ORDER BY created_at DESC LIMIT 1`,
        [generationId, stage],
      )
      .then((rows: readonly { outcome: string }[]) => {
        const row = rows[0];
        if (row === undefined) throw new Error(`Expected persisted ${stage} recovery probe.`);
        return row.outcome;
      });
  }

  function recoveryProbeObservations(
    generationId: string,
    stage: MediaFileEffectStage,
  ): Promise<readonly RecoveryProbeObservation[]> {
    return database.observer.query(
      `SELECT attempt, fence_token::text, operation_key, outcome, outbox_id, receipt_id
       FROM ${database.schema}.media_file_effect_recovery_probes
       WHERE generation_id=$1 AND stage=$2 ORDER BY created_at ASC`,
      [generationId, stage],
    );
  }

  async function uncertaintyRecoveryState(generationId: string): Promise<UncertaintyRecoveryState> {
    const rows: readonly UncertaintyRecoveryState[] = await database.observer.query(
      `SELECT operation.state AS operation_state, intent.state AS intent_state, fence.state AS fence_state,
              outbox.status AS outbox_status, receipt.status AS receipt_status,
              (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_outbox
               WHERE generation_id=$1 AND status='TERMINAL') AS terminal_outbox,
              (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_bytes
               WHERE generation_id=$1) AS bytes,
              (SELECT count(*)::integer FROM ${database.schema}.media_finalize_receipts
               WHERE generation_id=$1) AS finalization,
              (SELECT state FROM ${database.schema}.media_immutable_content WHERE id=$1) AS ready
       FROM ${database.schema}.media_file_effect_operations operation
       JOIN ${database.schema}.media_effect_intents intent ON intent.id=operation.intent_id
       JOIN ${database.schema}.media_stage_fences fence
         ON fence.generation_id=operation.generation_id AND fence.stage=operation.stage
       JOIN ${database.schema}.media_file_effect_outbox outbox ON outbox.operation_id=operation.id
       JOIN ${database.schema}.media_file_effect_work_receipts receipt
         ON receipt.outbox_id=outbox.id AND receipt.fence_token=outbox.fence_token
           AND receipt.attempt=outbox.attempt
       WHERE operation.generation_id=$1 AND operation.stage='WRITE'`,
      [generationId],
    );
    const row = rows[0];
    if (rows.length !== 1 || row === undefined)
      throw new Error('Expected one exact uncertainty recovery state.');
    return row;
  }

  async function currentStageReceipt(
    generationId: string,
    stage: MediaFileEffectStage,
  ): Promise<MediaFileEffectsDispatchReceipt> {
    const rows: readonly {
      readonly attempt: number;
      readonly fence_token: string;
      readonly generation_id: string;
      readonly operation_key: string;
      readonly outbox_id: string;
      readonly receipt_id: string;
      readonly session_id: string;
      readonly stage: MediaFileEffectStage;
    }[] = await database.observer.query(
      `SELECT outbox.id AS outbox_id, receipt.id AS receipt_id, outbox.generation_id,
              outbox.session_id, outbox.stage, outbox.operation_key,
              outbox.fence_token::text, outbox.attempt
       FROM ${database.schema}.media_file_effect_outbox outbox
       JOIN ${database.schema}.media_file_effect_work_receipts receipt
         ON receipt.outbox_id=outbox.id AND receipt.fence_token=outbox.fence_token
           AND receipt.attempt=outbox.attempt
       WHERE outbox.generation_id=$1 AND outbox.stage=$2
         AND outbox.status='LEASED' AND receipt.status='LEASED'`,
      [generationId, stage],
    );
    const row = rows[0];
    if (rows.length !== 1 || row === undefined)
      throw new Error(`Expected one current ${stage} receipt.`);
    return {
      attempt: row.attempt,
      fenceToken: Number(row.fence_token),
      generationId: row.generation_id,
      operationKey: row.operation_key,
      outboxId: row.outbox_id,
      receiptId: row.receipt_id,
      sessionId: row.session_id,
      stage: row.stage,
    };
  }

  function effectTerminalCounts(generationId: string): Promise<unknown> {
    return database.observer
      .query(
        `SELECT (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_work_receipts receipt
                   JOIN ${database.schema}.media_file_effect_outbox outbox ON outbox.id = receipt.outbox_id
                 WHERE outbox.generation_id = $1 AND outbox.stage = 'ALLOCATE') AS allocate_receipts,
                (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_sources WHERE generation_id = $1) AS source,
                (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_bytes WHERE generation_id = $1) AS bytes,
                (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_outbox
                 WHERE generation_id = $1 AND status IN ('PENDING', 'LEASED')) AS runnable,
                (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_outbox
                 WHERE generation_id = $1 AND stage IN ('WRITE', 'FINALIZE')) AS successors`,
        [generationId],
      )
      .then((rows: readonly unknown[]) => rows[0]);
  }

  function allocateArtifactCounts(generationId: string): Promise<unknown> {
    return database.observer
      .query(
        `SELECT (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_operations WHERE generation_id = $1 AND stage = 'ALLOCATE') AS operation,
                (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_outbox WHERE generation_id = $1 AND stage = 'ALLOCATE') AS outbox,
                (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_work_receipts WHERE generation_id = $1 AND stage = 'ALLOCATE') AS receipt,
                (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_sources WHERE generation_id = $1) AS source,
                (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_bytes WHERE generation_id = $1) AS bytes`,
        [generationId],
      )
      .then((rows: readonly unknown[]) => rows[0]);
  }

  function finalizeFactCount(generationId: string): Promise<number> {
    return database.observer
      .query(
        `SELECT count(*)::integer AS count FROM ${database.schema}.media_finalize_receipts WHERE generation_id = $1`,
        [generationId],
      )
      .then((rows: readonly { count: number }[]) => rows[0]?.count ?? 0);
  }

  function completedFinalizeReceiptCount(generationId: string): Promise<number> {
    return database.observer
      .query(
        `SELECT count(*)::integer AS count FROM ${database.schema}.media_file_effect_work_receipts receipt
         JOIN ${database.schema}.media_file_effect_outbox outbox ON outbox.id=receipt.outbox_id
         WHERE outbox.generation_id=$1 AND outbox.stage='FINALIZE'
           AND outbox.status='COMPLETED' AND receipt.status='COMPLETED'`,
        [generationId],
      )
      .then((rows: readonly { count: number }[]) => rows[0]?.count ?? 0);
  }

  function unfinishedOutboxCount(generationId: string): Promise<number> {
    return database.observer
      .query(
        `SELECT count(*)::integer AS count FROM ${database.schema}.media_file_effect_outbox
         WHERE generation_id = $1 AND status IN ('PENDING', 'LEASED')`,
        [generationId],
      )
      .then((rows: readonly { count: number }[]) => rows[0]?.count ?? 0);
  }

  function durableTarget(generationId: string): Promise<unknown> {
    return database.observer
      .query(
        `SELECT byte_length::text, sha256 FROM ${database.schema}.media_file_effect_bytes WHERE generation_id = $1`,
        [generationId],
      )
      .then((rows: readonly unknown[]) => rows[0]);
  }

  async function stageActivationState(
    generationId: string,
    stage: MediaFileEffectStage,
  ): Promise<StageActivationState> {
    const rows: readonly StageActivationState[] = await database.observer.query(
      `SELECT outbox.id AS outbox_id, outbox.operation_key, outbox.fence_token::text, outbox.attempt,
              outbox.status, outbox.retry_at, outbox.leased_until,
              receipt.id AS receipt_id, receipt.status AS receipt_status,
              fence.expires_at AS fence_expires_at,
              outbox.leased_until=fence.expires_at AS paired_deadline,
              clock_timestamp() AS measured_at
         FROM ${database.schema}.media_file_effect_outbox outbox
         JOIN ${database.schema}.media_stage_fences fence
           ON fence.generation_id=outbox.generation_id AND fence.stage=outbox.stage
              AND fence.token=outbox.fence_token AND fence.attempt=outbox.attempt
         JOIN ${database.schema}.media_file_effect_work_receipts receipt
           ON receipt.outbox_id=outbox.id AND receipt.fence_token=outbox.fence_token
              AND receipt.attempt=outbox.attempt
        WHERE outbox.generation_id=$1 AND outbox.stage=$2`,
      [generationId, stage],
    );
    const row = rows[0];
    if (rows.length !== 1 || row === undefined)
      throw new Error(`Expected one paired ${stage} authority and receipt.`);
    return row;
  }

  async function awaitNearPendingFenceExpiry(
    generationId: string,
    stage: MediaFileEffectStage,
  ): Promise<StageActivationState> {
    const timeoutAt = Date.now() + 45_000;
    for (;;) {
      const pending = await stageActivationState(generationId, stage);
      expect(pending.status).toBe('PENDING');
      expect(pending.receipt_status).toBe('PENDING');
      expect(pending.leased_until).toBeNull();
      const remaining = pending.fence_expires_at.getTime() - pending.measured_at.getTime();
      if (remaining <= 0) throw new Error(`Pending ${stage} fence expired before activation.`);
      if (remaining <= 8_000) {
        expect(pending.retry_at?.getTime() ?? 0).toBeLessThan(pending.measured_at.getTime());
        return pending;
      }
      if (Date.now() >= timeoutAt) throw new Error(`Pending ${stage} fence did not near expiry.`);
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
  }

  async function expectRenewedAuthority(
    pending: StageActivationState,
    receipt: MediaFileEffectsDispatchReceipt,
  ): Promise<void> {
    expect(receipt).toMatchObject({
      attempt: pending.attempt,
      fenceToken: Number(pending.fence_token) + 1,
      operationKey: pending.operation_key,
      outboxId: pending.outbox_id,
    });
    expect(receipt.receiptId).not.toBe(pending.receipt_id);
    const activated = await stageActivationState(receipt.generationId, receipt.stage);
    expect(activated).toMatchObject({
      attempt: pending.attempt,
      fence_token: String(receipt.fenceToken),
      operation_key: pending.operation_key,
      outbox_id: pending.outbox_id,
      paired_deadline: true,
      receipt_id: receipt.receiptId,
      receipt_status: 'LEASED',
      status: 'LEASED',
    });
    expect(activated.fence_expires_at.getTime()).toBeGreaterThan(
      pending.fence_expires_at.getTime(),
    );
    expect(activated.fence_expires_at.getTime() - activated.measured_at.getTime()).toBeGreaterThan(
      20_000,
    );
    const retired: readonly unknown[] = await database.observer.query(
      `SELECT status, completed_at IS NOT NULL AS retired
         FROM ${database.schema}.media_file_effect_work_receipts WHERE id=$1`,
      [pending.receipt_id],
    );
    expect(retired).toEqual([{ status: 'RETRY', retired: true }]);
  }

  async function awaitPendingRetryDue(generationId: string): Promise<void> {
    const read = async (): Promise<PendingRetryDeadline> => {
      const rows: readonly PendingRetryDeadline[] = await database.observer.query(
        `SELECT outbox.status, (outbox.retry_at <= clock_timestamp()) AS retry_due,
                (fence.expires_at > clock_timestamp()) AS fence_active
           FROM ${database.schema}.media_file_effect_outbox outbox
           JOIN ${database.schema}.media_stage_fences fence
             ON fence.generation_id=outbox.generation_id AND fence.stage=outbox.stage
                AND fence.token=outbox.fence_token
          WHERE outbox.generation_id=$1 AND outbox.stage='WRITE'`,
        [generationId],
      );
      const row = rows[0];
      if (rows.length !== 1 || row === undefined)
        throw new Error('Expected one scheduled WRITE retry.');
      return row;
    };
    const initial = await read();
    expect(initial.status).toBe('PENDING');
    expect(initial.retry_due).toBe(false);
    const timeoutAt = Date.now() + 45_000;
    for (;;) {
      const current = await read();
      if (current.retry_due === true && current.fence_active === true) return;
      if (Date.now() >= timeoutAt)
        throw new Error('Scheduled WRITE retry did not become due under active authority.');
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
  }

  async function awaitWriteAuthorityDue(receipt: MediaFileEffectsDispatchReceipt): Promise<void> {
    const read = async (): Promise<AuthorityDeadlines> => {
      const rows: readonly AuthorityDeadlines[] = await database.observer.query(
        `SELECT outbox.status, outbox.leased_until,
                (outbox.leased_until <= clock_timestamp()) AS outbox_due,
                (fence.expires_at <= clock_timestamp()) AS fence_due
           FROM ${database.schema}.media_file_effect_outbox outbox
           JOIN ${database.schema}.media_stage_fences fence
             ON fence.generation_id=outbox.generation_id AND fence.stage=outbox.stage AND fence.token=outbox.fence_token
          WHERE outbox.id=$1 AND outbox.generation_id=$2 AND outbox.stage='WRITE' AND outbox.fence_token=$3`,
        [receipt.outboxId, receipt.generationId, receipt.fenceToken],
      );
      const row = rows[0];
      if (rows.length !== 1 || row === undefined)
        throw new Error('Expected one live WRITE authority.');
      return row;
    };
    const initial = await read();
    expect(initial.status).toBe('LEASED');
    expect(initial.outbox_due).toBe(false);
    expect(initial.fence_due).toBe(false);
    const timeoutAt = Date.now() + 45_000;
    for (;;) {
      const current = await read();
      if (current.outbox_due === true && current.fence_due === true) return;
      if (Date.now() >= timeoutAt)
        throw new Error('WRITE authority did not become due within 45 seconds.');
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
  }

  async function awaitStageAuthorityDue(
    receipt: MediaFileEffectsDispatchReceipt,
    stage: MediaFileEffectStage,
  ): Promise<void> {
    const read = async (): Promise<AuthorityDeadlines> => {
      const rows: readonly AuthorityDeadlines[] = await database.observer.query(
        `SELECT outbox.status, outbox.leased_until,
                (outbox.leased_until <= clock_timestamp()) AS outbox_due,
                (fence.expires_at <= clock_timestamp()) AS fence_due
           FROM ${database.schema}.media_file_effect_outbox outbox
           JOIN ${database.schema}.media_stage_fences fence
             ON fence.generation_id=outbox.generation_id AND fence.stage=outbox.stage AND fence.token=outbox.fence_token
          WHERE outbox.id=$1 AND outbox.generation_id=$2 AND outbox.stage=$3 AND outbox.fence_token=$4`,
        [receipt.outboxId, receipt.generationId, stage, receipt.fenceToken],
      );
      const row = rows[0];
      if (rows.length !== 1 || row === undefined)
        throw new Error(`Expected one live ${stage} authority.`);
      return row;
    };
    const initial = await read();
    expect(initial.status).toBe('LEASED');
    expect(initial.outbox_due).toBe(false);
    expect(initial.fence_due).toBe(false);
    const timeoutAt = Date.now() + 45_000;
    for (;;) {
      const current = await read();
      if (current.outbox_due === true && current.fence_due === true) return;
      if (Date.now() >= timeoutAt)
        throw new Error(`${stage} authority did not become due within 45 seconds.`);
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
  }
});

interface AuthorityDeadlines {
  readonly fence_due: boolean;
  readonly leased_until: Date;
  readonly outbox_due: boolean;
  readonly status: string;
}

interface FactoryInternals {
  readonly service: { readonly effects: MediaFileEffectsRuntimePort };
}

function runtimeOf(factory: TypeOrmMediaFileEffectsFactory): MediaFileEffectsRuntimePort {
  return (factory as unknown as FactoryInternals).service.effects;
}

class ExactIngress implements MediaSourceIngressPort {
  public constructor(protected readonly bytes: Buffer) {}

  public async reserve(): Promise<MediaSpoolReservation> {
    return new ExactReservation(this.bytes);
  }
}

class ExactReservation implements MediaSpoolReservation {
  public constructor(private readonly bytes: Buffer) {}

  public async validate(): Promise<{
    readonly kind: 'ok';
    readonly value: { readonly byteLength: number; readonly kind: 'PDF'; readonly sha256: string };
  }> {
    return {
      kind: 'ok',
      value: { kind: 'PDF', byteLength: this.bytes.length, sha256: MDI003_PDF_FIXTURE.sha256 },
    };
  }

  public openReadStream(): Readable {
    return Readable.from([this.bytes]);
  }

  public async release(): Promise<void> {}
}

class CountingIngress extends ExactIngress {
  public reserveCalls = 0;
  public sourceOpenCalls = 0;
  public validateCalls = 0;

  public override async reserve(): Promise<MediaSpoolReservation> {
    this.reserveCalls += 1;
    return new CountingReservation(
      this.bytes,
      () => {
        this.sourceOpenCalls += 1;
      },
      () => {
        this.validateCalls += 1;
      },
    );
  }
}

class BusyOnceIngress extends CountingIngress {
  public async reserveForFinalization(): Promise<MediaFinalizationReservationResult> {
    if (!this.busyReturned) {
      this.busyReturned = true;
      return { kind: 'BUSY' };
    }
    return { kind: 'RESERVED', reservation: await this.reserve() };
  }

  private busyReturned = false;
}

class CountingReservation extends ExactReservation {
  public constructor(
    bytes: Buffer,
    private readonly onOpenReadStream: () => void,
    private readonly onValidate: () => void,
  ) {
    super(bytes);
  }

  public override async validate(): Promise<{
    readonly kind: 'ok';
    readonly value: { readonly byteLength: number; readonly kind: 'PDF'; readonly sha256: string };
  }> {
    this.onValidate();
    return super.validate();
  }

  public override openReadStream(): Readable {
    this.onOpenReadStream();
    return super.openReadStream();
  }
}

class UnavailableIngress implements MediaSourceIngressPort {
  public reserveCalls = 0;

  public async reserve(): Promise<null> {
    this.reserveCalls += 1;
    return null;
  }
}
