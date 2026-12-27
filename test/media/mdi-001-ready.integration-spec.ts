import { randomUUID } from 'node:crypto';

import type {
  MediaFileGenerationRef,
  MediaReadExactContent,
} from '../../src/modules/media/application/contracts/media-immutable-content.contracts';
import type { MediaFileKind } from '../../src/modules/media/application/contracts/media-source.contracts';
import { TypeOrmMediaImmutableContentFactory } from '../../src/modules/media/infrastructure/persistence/typeorm-media-immutable-content.factory';
import type { BindingCourse } from '../catalog/catalog-media-binding.fixture';
import { startWriterTransaction } from '../fixtures/catalog-publication-lock.fixture';
import { awaitTestLatch, expectDatabaseBlock, testLatch } from '../learning/learning.fixture';
import {
  type MediaTestDatabase,
  holdMediaPointer,
  makeMediaDraft,
  readAdmittedFixture,
  startMediaTestDatabase,
  startMediaWriteBarrier,
} from './mdi-001.fixture';

interface PendingFile {
  readonly reference: MediaFileGenerationRef;
  readonly selection: MediaReadExactContent;
  readonly sessionId: string;
  readonly allocationId: string;
  readonly expectedVersion: number;
  readonly expectedSha256: string;
  readonly expectedLength: number;
}

interface FinalizeFixture {
  readonly generationId: string;
  readonly sessionId: string;
  readonly intentId: string;
  readonly stage: 'ALLOCATE' | 'WRITE' | 'FINALIZE';
  readonly fenceToken: number;
  readonly sourceIdentity: string;
  readonly objectIdentity: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly expectedVersion: number;
  readonly verifier: string;
  readonly status: 'PENDING' | 'VERIFIED';
}

interface Replacement {
  readonly draft: BindingCourse;
  readonly old: PendingFile;
  readonly next: PendingFile;
  readonly proof: FinalizeFixture;
  readonly receiptId: string;
}

describe('MDI1-AC-03 production private READY recorder and durable read guard', () => {
  let database: MediaTestDatabase;
  let writer: TypeOrmMediaImmutableContentFactory;
  let reader: TypeOrmMediaImmutableContentFactory;

  beforeAll(async () => {
    database = await startMediaTestDatabase();
    writer = new TypeOrmMediaImmutableContentFactory(database.source);
    reader = new TypeOrmMediaImmutableContentFactory(database.observer);
  });

  afterAll(async () => {
    await database?.close();
  });

  it.each(['VIDEO', 'PDF'] as const)(
    'AC03 records exact trusted %s evidence once without activating',
    async (kind) => {
      const draft = await makeMediaDraft(database, [kind]);
      const file = await reserveFile(draft, kind);
      await expect(reader.readExactContent(file.selection)).resolves.toEqual({ kind: 'NOT_READY' });
      await expect(activate(file, 0)).resolves.toEqual({ kind: 'NOT_READY' });
      const proof = await seedTrustedFinalize(database, file);
      const receiptId = await insertReceipt(database, proof);
      expect(await observedRecorderState(database, proof, receiptId)).toEqual([
        {
          candidate: 'PENDING',
          ready_receipt_id: null,
          session: 'VERIFIED',
          intent: 'PENDING',
          fence: 'ACTIVE',
          consumed: false,
        },
      ]);
      await expect(record(file, receiptId)).resolves.toEqual({
        kind: 'RECORDED',
        reference: file.reference,
      });
      await expect(reader.readExactContent(file.selection)).resolves.toEqual({
        kind: 'READY',
        reference: file.reference,
      });
      await expect(
        reader.readExactContent({
          ...file.selection,
          bindingVersion: file.reference.bindingVersion + 1,
        }),
      ).resolves.toEqual({ kind: 'ABSENT' });
      await expect(reader.readPresentation(file.selection.association)).resolves.toEqual({
        kind: 'FOUND',
        activeRef: null,
        contentVersion: 0,
      });
      const completed = [
        {
          candidate: 'READY',
          ready_receipt_id: receiptId,
          session: 'CONSUMED',
          intent: 'COMPLETED',
          fence: 'COMPLETED',
          consumed: true,
        },
      ];
      expect(await observedRecorderState(database, proof, receiptId)).toEqual(completed);
      await expect(activate(file, 0)).resolves.toEqual({
        kind: 'ACTIVATED',
        activeRef: file.reference.contentRef,
        contentVersion: 1,
      });
      await expect(record(file, receiptId)).resolves.toEqual({
        kind: 'REPLAY',
        reference: file.reference,
      });
      const duplicateId = await insertReceipt(database, proof);
      await expect(record(file, duplicateId)).resolves.toMatchObject({
        kind: expect.stringMatching(/^(MISMATCH|STALE_OR_CONFLICT)$/u),
      });
      expect(await observedRecorderState(database, proof, receiptId)).toEqual(completed);
      expect(await observedRecorderState(database, proof, duplicateId)).toEqual([
        { ...completed[0], consumed: false },
      ]);
      await expect(
        database.observer.query(
          `UPDATE ${database.schema}.media_immutable_content SET state = 'FAILED', ready_at = NULL, ready_receipt_id = NULL WHERE id = $1`,
          [file.reference.generationId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    },
  );

  it('AC03 rejects missing, untrusted and incompatible evidence without publishing any replacement', async () => {
    const replacement = await makeReplacement('VIDEO');
    const { old, next, proof, receiptId } = replacement;
    const foreignDraft = await makeMediaDraft(database, ['VIDEO']);
    const foreign = await reserveFile(foreignDraft, 'VIDEO');
    const foreignProof = await seedTrustedFinalize(database, foreign);

    const forged = {
      generationId: next.reference.generationId,
      finalizeReceiptId: randomUUID(),
      status: 'VERIFIED',
      verifier: 'MEDIA_FINALIZER',
    };
    await expect(writer.recordReady(forged)).resolves.toEqual({ kind: 'NOT_VERIFIED' });
    await expectReplacementPending(old, next);
    await expect(
      database.observer.query(
        `UPDATE ${database.schema}.media_immutable_content SET state = 'READY', ready_at = clock_timestamp(), ready_receipt_id = $2 WHERE id = $1`,
        [next.reference.generationId, receiptId],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      database.observer.query(
        `UPDATE ${database.schema}.media_presentation_pointers SET active_ref = $3, content_version = 2 WHERE course_id = $1 AND stable_lesson_id = $2`,
        [
          next.selection.association.courseId,
          next.selection.association.stableLessonId,
          next.reference.contentRef,
        ],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    const negatives: readonly Partial<FinalizeFixture>[] = [
      { status: 'PENDING' },
      { verifier: 'UNTRUSTED_FIXTURE' },
      { generationId: foreign.reference.generationId },
      { stage: 'WRITE' },
      { intentId: next.allocationId },
      { intentId: foreignProof.intentId },
      { sessionId: foreign.sessionId },
      { sourceIdentity: `${proof.sourceIdentity}-different` },
      { objectIdentity: randomUUID() },
      { sha256: 'f'.repeat(64) },
      { byteLength: proof.byteLength + 1 },
      { expectedVersion: proof.expectedVersion + 1 },
      { fenceToken: proof.fenceToken + 1 },
    ];
    for (const mismatch of negatives) {
      const wrongId = await insertReceipt(database, { ...proof, ...mismatch });
      const before = await observedRecorderState(database, proof, wrongId);
      await expect(record(next, wrongId)).resolves.toMatchObject({
        kind: expect.stringMatching(/^(NOT_VERIFIED|MISMATCH|STALE_OR_CONFLICT)$/u),
      });
      expect(await observedRecorderState(database, proof, wrongId)).toEqual(before);
      await expectReplacementPending(old, next);
    }
    await expect(reader.readExactContent(foreign.selection)).resolves.toEqual({
      kind: 'NOT_READY',
    });
    await expect(record(next, receiptId)).resolves.toEqual({
      kind: 'RECORDED',
      reference: next.reference,
    });
    await expect(reader.readPresentation(old.selection.association)).resolves.toEqual({
      kind: 'FOUND',
      activeRef: old.reference.contentRef,
      contentVersion: 1,
    });
  });

  it('AC03 refuses a failed generation and an expired current fence', async () => {
    const failed = await makeReplacement('PDF');
    await database.observer.query(
      `UPDATE ${database.schema}.media_immutable_content SET state = 'FAILED' WHERE id = $1`,
      [failed.next.reference.generationId],
    );
    await expect(record(failed.next, failed.receiptId)).resolves.toMatchObject({
      kind: expect.stringMatching(/^(NOT_VERIFIED|STALE_OR_CONFLICT)$/u),
    });
    await expectReplacementPending(failed.old, failed.next);

    const expired = await makeReplacement('VIDEO');
    await expireCurrentFence(expired.proof);
    const expiredId = await insertReceipt(database, {
      ...expired.proof,
      fenceToken: expired.proof.fenceToken + 1,
    });
    const before = await observedRecorderState(database, expired.proof, expiredId);
    await expect(record(expired.next, expiredId)).resolves.toMatchObject({
      kind: expect.stringMatching(/^(NOT_VERIFIED|STALE_OR_CONFLICT)$/u),
    });
    expect(await observedRecorderState(database, expired.proof, expiredId)).toEqual(before);
    await expectReplacementPending(expired.old, expired.next);
  });

  it('AC03 uses the fence after a competing takeover commits on a distinct database session', async () => {
    const { old, next, proof, receiptId } = await makeReplacement('VIDEO');
    const gate = testLatch();
    const claim = await startWriterTransaction(database.observer, async (manager) => {
      await manager.query(
        `UPDATE ${database.schema}.media_stage_fences SET token = token + 1, attempt = attempt + 1
        WHERE generation_id = $1 AND stage = 'FINALIZE'`,
        [next.reference.generationId],
      );
      await gate.pause();
    });
    let stale: Promise<unknown> | undefined;
    try {
      await awaitTestLatch(gate, claim.promise);
      stale = record(next, receiptId);
      const recorderPid = await expectDatabaseBlock(
        database.observer,
        null,
        claim.pid,
        /media_stage_fences/u,
      );
      expect(recorderPid).not.toBe(claim.pid);
      await expectReplacementPending(old, next);
    } finally {
      gate.release();
      await claim.promise;
    }
    await expect(stale).resolves.toEqual({ kind: 'STALE_OR_CONFLICT' });
    await expectReplacementPending(old, next);
    const current = await insertReceipt(database, { ...proof, fenceToken: proof.fenceToken + 1 });
    await expect(record(next, current)).resolves.toEqual({
      kind: 'RECORDED',
      reference: next.reference,
    });
    await expect(reader.readPresentation(old.selection.association)).resolves.toEqual({
      kind: 'FOUND',
      activeRef: old.reference.contentRef,
      contentVersion: 1,
    });
  });

  it('AC03 rolls back candidate, receipt, intent, session and fence when PostgreSQL refuses COMMIT', async () => {
    const { old, next, proof, receiptId } = await makeReplacement('PDF');
    const before = await observedRecorderState(database, proof, receiptId);
    const { observer, schema } = database;
    await observer.query(`CREATE FUNCTION ${schema}.mdi_test_refuse_ready_commit() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.id::text = TG_ARGV[0] AND OLD.state = 'PENDING' AND NEW.state = 'READY' THEN
          RAISE EXCEPTION 'Test-only deferred READY refusal';
        END IF;
        RETURN NEW;
      END; $$`);
    await observer.query(`CREATE CONSTRAINT TRIGGER mdi_test_refuse_ready_commit AFTER UPDATE ON ${schema}.media_immutable_content
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${schema}.mdi_test_refuse_ready_commit('${next.reference.generationId}')`);
    try {
      await expect(record(next, receiptId)).resolves.toEqual({ kind: 'UNAVAILABLE' });
      expect(await observedRecorderState(database, proof, receiptId)).toEqual(before);
      await expectReplacementPending(old, next);
    } finally {
      await observer.query(
        `DROP TRIGGER mdi_test_refuse_ready_commit ON ${schema}.media_immutable_content`,
      );
      await observer.query(`DROP FUNCTION ${schema}.mdi_test_refuse_ready_commit()`);
    }
    await expect(record(next, receiptId)).resolves.toEqual({
      kind: 'RECORDED',
      reference: next.reference,
    });
  });

  it('AC03 observes an overlapping replay and no READY on the fresh observer before the first commit', async () => {
    const { old, next, proof, receiptId } = await makeReplacement('VIDEO');
    const barrier = await startMediaWriteBarrier(
      database,
      'media_immutable_content',
      next.selection.association.courseId,
    );
    const pending: Promise<unknown>[] = [];
    try {
      pending.push(record(next, receiptId));
      const firstPid = await expectDatabaseBlock(
        database.observer,
        null,
        barrier.pid,
        /media_immutable_content/u,
      );
      pending.push(record(next, receiptId));
      const replayPid = await expectDatabaseBlock(
        database.observer,
        null,
        firstPid,
        /media_immutable_content|pg_advisory_xact_lock/u,
      );
      expect(new Set([barrier.pid, firstPid, replayPid]).size).toBe(3);
      await expectReplacementPending(old, next);
      await barrier.release();
      await expect(Promise.all(pending)).resolves.toEqual([
        { kind: 'RECORDED', reference: next.reference },
        { kind: 'REPLAY', reference: next.reference },
      ]);
      expect(await observedRecorderState(database, proof, receiptId)).toMatchObject([
        { candidate: 'READY', ready_receipt_id: receiptId, consumed: true },
      ]);
    } finally {
      await barrier.release();
      await Promise.allSettled(pending);
      await barrier.dispose();
    }
  });

  it('AC03 cannot publish a verified replacement after a competing activation advances the version', async () => {
    const { draft, old, next, proof, receiptId } = await makeReplacement('VIDEO');
    const winner = await reserveFile(draft, 'VIDEO', 1);
    const winningProof = await seedTrustedFinalize(database, winner);
    await expect(record(winner, await insertReceipt(database, winningProof))).resolves.toEqual({
      kind: 'RECORDED',
      reference: winner.reference,
    });
    const before = await observedRecorderState(database, proof, receiptId);
    const barrier = await startMediaWriteBarrier(
      database,
      'media_presentation_pointers',
      draft.courseId,
    );
    const pending: Promise<unknown>[] = [];
    try {
      pending.push(activate(winner, 1));
      const activationPid = await expectDatabaseBlock(
        database.observer,
        null,
        barrier.pid,
        /media_presentation_pointers/u,
      );
      pending.push(record(next, receiptId));
      const recorderPid = await expectDatabaseBlock(
        database.observer,
        null,
        activationPid,
        /media_presentation_pointers|pg_advisory_xact_lock/u,
      );
      expect(new Set([barrier.pid, activationPid, recorderPid]).size).toBe(3);
      await expectReplacementPending(old, next);
      await barrier.release();
      await expect(Promise.all(pending)).resolves.toEqual([
        { kind: 'ACTIVATED', activeRef: winner.reference.contentRef, contentVersion: 2 },
        { kind: 'STALE_OR_CONFLICT' },
      ]);
      expect(await observedRecorderState(database, proof, receiptId)).toEqual(before);
      await expect(reader.readExactContent(next.selection)).resolves.toEqual({ kind: 'NOT_READY' });
      await expect(reader.readExactContent(old.selection)).resolves.toEqual({
        kind: 'READY',
        reference: old.reference,
      });
      await expect(reader.readPresentation(old.selection.association)).resolves.toEqual({
        kind: 'FOUND',
        activeRef: winner.reference.contentRef,
        contentVersion: 2,
      });
    } finally {
      await barrier.release();
      await Promise.allSettled(pending);
      await barrier.dispose();
    }
  });

  it('AC03 retains the original generation and receipt if the caller mutates the command while it waits', async () => {
    const { draft, old, next, proof, receiptId } = await makeReplacement('VIDEO');
    const other = await reserveFile(draft, 'VIDEO', 1);
    const otherProof = await seedTrustedFinalize(database, other);
    const otherReceiptId = await insertReceipt(database, otherProof);
    const originalBefore = await observedRecorderState(database, proof, receiptId);
    const otherBefore = await observedRecorderState(database, otherProof, otherReceiptId);
    const command = { generationId: next.reference.generationId, finalizeReceiptId: receiptId };
    const holder = await holdMediaPointer(database, next.selection.association);
    const pending = writer.recordReady(command);
    try {
      const recorderPid = await expectDatabaseBlock(
        database.observer,
        null,
        holder.pid,
        /media_presentation_pointers/u,
      );
      expect(recorderPid).not.toBe(holder.pid);
      expect(await observedRecorderState(database, proof, receiptId)).toEqual(originalBefore);
      command.generationId = other.reference.generationId;
      command.finalizeReceiptId = otherReceiptId;
    } finally {
      await holder.release();
    }
    await expect(pending).resolves.toEqual({ kind: 'RECORDED', reference: next.reference });
    expect(await observedRecorderState(database, proof, receiptId)).toMatchObject([
      { candidate: 'READY', ready_receipt_id: receiptId, consumed: true },
    ]);
    expect(await observedRecorderState(database, otherProof, otherReceiptId)).toEqual(otherBefore);
    await expect(reader.readExactContent(next.selection)).resolves.toEqual({
      kind: 'READY',
      reference: next.reference,
    });
    await expect(reader.readExactContent(other.selection)).resolves.toEqual({ kind: 'NOT_READY' });
    await expect(reader.readPresentation(old.selection.association)).resolves.toEqual({
      kind: 'FOUND',
      activeRef: old.reference.contentRef,
      contentVersion: 1,
    });
  });

  async function reserveFile(
    draft: BindingCourse,
    kind: MediaFileKind,
    expectedVersion = 0,
  ): Promise<PendingFile> {
    return database.source.transaction(async (manager) => {
      const admitted = await readAdmittedFixture(manager, database, draft);
      const expectedSha256 = 'b'.repeat(64);
      const expectedLength = 210;
      const outcome = await TypeOrmMediaImmutableContentFactory.withAdmittedTransaction(
        manager,
        admitted,
      ).reserveFile({
        idempotencyKey: randomUUID(),
        kind,
        expectedPresentationVersion: expectedVersion,
        expectedByteLength: expectedLength,
        expectedSha256,
        expiresAt: new Date(Date.now() + 600_000),
      });
      expect(outcome).toMatchObject({ kind: 'CREATED' });
      if (!('reference' in outcome)) throw new Error('Expected a file generation to be created.');
      const { reference, sessionId, initialIntentId } = outcome;
      return {
        reference,
        selection: {
          association: admitted.association,
          contentRef: reference.contentRef,
          bindingVersion: reference.bindingVersion,
        },
        allocationId: initialIntentId,
        sessionId,
        expectedVersion,
        expectedSha256,
        expectedLength,
      };
    });
  }

  async function makeReplacement(kind: MediaFileKind): Promise<Replacement> {
    const draft = await makeMediaDraft(database, [kind]);
    const old = await reserveFile(draft, kind);
    const oldProof = await seedTrustedFinalize(database, old);
    await expect(record(old, await insertReceipt(database, oldProof))).resolves.toMatchObject({
      kind: 'RECORDED',
    });
    await expect(activate(old, 0)).resolves.toMatchObject({ kind: 'ACTIVATED' });
    const next = await reserveFile(draft, kind, 1);
    const proof = await seedTrustedFinalize(database, next);
    const receiptId = await insertReceipt(database, proof);
    await expectReplacementPending(old, next);
    return { draft, old, next, proof, receiptId };
  }

  function record(file: PendingFile, receiptId: string): Promise<unknown> {
    return writer.recordReady({
      generationId: file.reference.generationId,
      finalizeReceiptId: receiptId,
    });
  }

  function activate(file: PendingFile, version: number): Promise<unknown> {
    return writer.activate({
      ...file.selection,
      contentKind: file.reference.kind,
      expectedContentVersion: version,
    });
  }

  async function expectReplacementPending(old: PendingFile, next: PendingFile): Promise<void> {
    await expect(reader.readExactContent(old.selection)).resolves.toEqual({
      kind: 'READY',
      reference: old.reference,
    });
    const result = await reader.readExactContent(next.selection);
    expect(result.kind).toBe('NOT_READY');
    await expect(reader.readPresentation(old.selection.association)).resolves.toEqual({
      kind: 'FOUND',
      activeRef: old.reference.contentRef,
      contentVersion: 1,
    });
  }

  async function expireCurrentFence(proof: FinalizeFixture): Promise<void> {
    await database.observer.query(
      `UPDATE ${database.schema}.media_stage_fences
        SET token = token + 1, attempt = attempt + 1, expires_at = clock_timestamp() - interval '1 second'
        WHERE generation_id = $1 AND stage = 'FINALIZE'`,
      [proof.generationId],
    );
  }
});

/** Seeds only the independent trusted receipt boundary. It performs no storage or byte verification. */
async function seedTrustedFinalize(
  database: MediaTestDatabase,
  file: PendingFile,
): Promise<FinalizeFixture> {
  const { schema } = database;
  const generationId = file.reference.generationId;
  const sourceIdentity = `fixture-source:${randomUUID()}`;
  const intentId = randomUUID();
  const fenceToken = 1;
  return database.observer.transaction(async (manager) => {
    const session: readonly Record<string, unknown>[] = await manager.query(
      `SELECT staging_identity, final_object_identity FROM ${schema}.media_upload_sessions
       WHERE id = $1 AND generation_id = $2 AND state = 'OPEN'`,
      [file.sessionId, generationId],
    );
    const input = session[0];
    if (
      session.length !== 1 ||
      typeof input?.staging_identity !== 'string' ||
      typeof input.final_object_identity !== 'string'
    ) {
      throw new Error('Expected a durable OPEN session from the real producer.');
    }
    await manager.query(
      `UPDATE ${schema}.media_upload_sessions SET state = 'VERIFIED',
        verified_source_identity = $2, verified_adapter_version = 'fixture-adapter/v1',
        verified_sha256 = $3, verified_byte_length = $4 WHERE id = $1`,
      [file.sessionId, sourceIdentity, file.expectedSha256, file.expectedLength],
    );
    await manager.query(
      `UPDATE ${schema}.media_effect_intents SET state = 'COMPLETED' WHERE id = $1`,
      [file.allocationId],
    );
    for (const stage of ['WRITE', 'FINALIZE']) {
      await manager.query(
        `INSERT INTO ${schema}.media_effect_intents
        (id, generation_id, session_id, stage, staging_identity, final_object_identity, expected_sha256,
         expected_byte_length, expected_content_version, correlation_id, payload_version, state)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1,$11)`,
        [
          stage === 'FINALIZE' ? intentId : randomUUID(),
          generationId,
          file.sessionId,
          stage,
          input.staging_identity,
          input.final_object_identity,
          file.expectedSha256,
          file.expectedLength,
          file.expectedVersion,
          randomUUID(),
          stage === 'FINALIZE' ? 'PENDING' : 'COMPLETED',
        ],
      );
    }
    await manager.query(
      `INSERT INTO ${schema}.media_stage_fences (generation_id, stage, intent_id, token, attempt, expires_at, state)
      VALUES ($1,'FINALIZE',$2,$3,1,clock_timestamp() + interval '10 minutes','ACTIVE')`,
      [generationId, intentId, fenceToken],
    );
    return {
      generationId,
      sessionId: file.sessionId,
      intentId,
      stage: 'FINALIZE',
      fenceToken,
      sourceIdentity,
      objectIdentity: input.final_object_identity,
      sha256: file.expectedSha256,
      byteLength: file.expectedLength,
      expectedVersion: file.expectedVersion,
      verifier: 'MEDIA_FINALIZER',
      status: 'VERIFIED',
    };
  });
}

async function insertReceipt(database: MediaTestDatabase, proof: FinalizeFixture): Promise<string> {
  const id = randomUUID();
  await database.observer.query(
    `INSERT INTO ${database.schema}.media_finalize_receipts
    (id, generation_id, session_id, intent_id, stage, fence_token, source_identity, object_identity,
     sha256, byte_length, expected_content_version, verifier, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      id,
      proof.generationId,
      proof.sessionId,
      proof.intentId,
      proof.stage,
      proof.fenceToken,
      proof.sourceIdentity,
      proof.objectIdentity,
      proof.sha256,
      proof.byteLength,
      proof.expectedVersion,
      proof.verifier,
      proof.status,
    ],
  );
  return id;
}

function observedRecorderState(
  database: MediaTestDatabase,
  proof: FinalizeFixture,
  receiptId: string,
): Promise<unknown> {
  return database.observer.query(
    `SELECT g.state AS candidate, g.ready_receipt_id, s.state AS session,
      i.state AS intent, f.state AS fence, r.consumed_at IS NOT NULL AS consumed
    FROM ${database.schema}.media_immutable_content g
    JOIN ${database.schema}.media_upload_sessions s ON s.generation_id = g.id
    JOIN ${database.schema}.media_effect_intents i ON i.generation_id = g.id AND i.stage = 'FINALIZE'
    JOIN ${database.schema}.media_stage_fences f ON f.generation_id = g.id AND f.stage = 'FINALIZE'
    JOIN ${database.schema}.media_finalize_receipts r ON r.id = $2
    WHERE g.id = $1`,
    [proof.generationId, receiptId],
  );
}
