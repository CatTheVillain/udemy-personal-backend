import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

import { DataSource, QueryFailedError } from 'typeorm';

import type {
  MediaFileEffectRecoveryResult,
  MediaFileEffectsDispatchReceipt,
} from '../../src/modules/media/application/contracts/media-file-effects.contracts';
import type {
  MediaFileGenerationRef,
  MediaRecordFileReadyResult,
} from '../../src/modules/media/application/contracts/media-immutable-content.contracts';
import type {
  MediaIngestResult,
  MediaValidatedFile,
} from '../../src/modules/media/application/contracts/media-ingest.contracts';
import type {
  MediaSourceIngressPort,
  MediaSpoolReservation,
} from '../../src/modules/media/application/interfaces/media-source-ingress.port';
import {
  TypeOrmMediaFileEffectsFactory,
  TypeOrmMediaFileEffectsRepository,
} from '../../src/modules/media/infrastructure/persistence/typeorm-media-file-effects.factory';
import { TypeOrmMediaImmutableContentFactory } from '../../src/modules/media/infrastructure/persistence/typeorm-media-immutable-content.factory';
import type { BindingCourse } from '../catalog/catalog-media-binding.fixture';
import { type TestLatch, awaitTestLatch, testLatch } from '../learning/learning.fixture';
import {
  type MediaTestDatabase,
  makeMediaDraft,
  readAdmittedFixture,
  startMediaTestDatabase,
} from './mdi-001.fixture';
import { MDI003_PDF_FIXTURE } from './mdi-003.fixture';

type Participant = 'READY' | 'recovery';
type ContestedStatement = 'generation lock' | 'session lock' | 'probe insert';
type QueryArguments = [sql: string, parameters?: unknown[], structuredResult?: boolean];

interface QueryTarget {
  query(...args: QueryArguments): Promise<unknown>;
}

interface Fixture {
  readonly reference: MediaFileGenerationRef;
  readonly receipt: MediaFileEffectsDispatchReceipt;
  readonly finalizeReceiptId: string;
}

interface IssuedStatement {
  readonly side: Participant;
  readonly pid: number;
  readonly sql: string;
  readonly statement: ContestedStatement;
  readonly finished: boolean;
}

interface DriverFailure {
  readonly side: Participant;
  readonly pid: number;
  readonly statement: ContestedStatement | undefined;
  readonly code: string | undefined;
  readonly detail: string | undefined;
  readonly where: string | undefined;
}

interface SqlState {
  readonly code?: string;
  readonly detail?: string;
  readonly where?: string;
}

interface LockActivity {
  readonly query: string;
  readonly blockers: readonly number[];
  readonly wait: string;
}

interface Contention {
  readonly waiter: number;
  readonly blocker: number;
  readonly statement: ContestedStatement;
  readonly wait: string;
}

interface RecoveryProbe {
  readonly id: string;
  readonly receiptId: string;
  readonly outboxId: string;
  readonly generationId: string;
  readonly stage: string;
  readonly operationKey: string;
  readonly fenceToken: string;
  readonly attempt: number;
  readonly outcome: string;
  readonly observedAt: Date | null;
}

interface WorkReceipt {
  readonly id: string;
  readonly status: string;
  readonly fenceToken: string;
  readonly attempt: number;
}

interface Monitor {
  readonly beforeProbe: TestLatch;
  readonly afterGenerationLock: TestLatch;
  readonly beforeObservation: TestLatch;
  readonly statements: IssuedStatement[];
  readonly failures: DriverFailure[];
  readonly transactions: Record<Participant, number[]>;
}

// Only the byte ingress collaborator is synthetic. The PostgreSQL worker and all durable effects are real.
const fixtureIngress: MediaSourceIngressPort = {
  async reserve(): Promise<MediaSpoolReservation> {
    return {
      async validate(): Promise<MediaIngestResult<MediaValidatedFile>> {
        const { kind, byteLength, sha256 } = MDI003_PDF_FIXTURE;
        return { kind: 'ok', value: { kind, byteLength, sha256 } };
      },
      openReadStream: (): Readable => Readable.from([MDI003_PDF_FIXTURE.bytes]),
      release: async (): Promise<void> => undefined,
    };
  },
};

describe('Private FILE readiness and recovery on PostgreSQL', () => {
  let database: MediaTestDatabase;
  let recoverySource: DataSource;
  let version: string;

  beforeAll(async () => {
    database = await startMediaTestDatabase();
    recoverySource = new DataSource(database.source.options);
    await recoverySource.initialize();
    const [row] = await database.observer.query<{ version: string }[]>(
      "SELECT current_setting('server_version') AS version",
    );
    if (row === undefined) throw new Error('Expected a PostgreSQL version.');
    version = row.version;
  });

  afterAll(async () => {
    try {
      if (recoverySource?.isInitialized) await recoverySource.destroy();
    } finally {
      await database?.close();
    }
  });

  it.each<Participant>(['READY', 'recovery'])(
    'converges on the exact FINALIZE receipt with %s leading',
    async (lead) => {
      const draft = await makeMediaDraft(database, ['PDF']);
      const admitted = await readAdmittedFixture(database.observer.manager, database, draft);
      const recorder = new TypeOrmMediaImmutableContentFactory(database.source);
      const effects = new TypeOrmMediaFileEffectsFactory(database.source, fixtureIngress);
      const recoveredEffects = new TypeOrmMediaFileEffectsFactory(recoverySource, fixtureIngress);
      const previous = await prepareProof(database, draft, 0);
      await expect(effects.consume(previous.receipt)).resolves.toMatchObject({ kind: 'COMPLETED' });
      await expect(
        recorder.activate({
          association: admitted.association,
          contentKind: 'PDF',
          contentRef: previous.reference.contentRef,
          expectedContentVersion: 0,
        }),
      ).resolves.toEqual({
        kind: 'ACTIVATED',
        activeRef: previous.reference.contentRef,
        contentVersion: 1,
      });

      const fixture = await prepareProof(database, draft, 1);
      const { receipt, reference, finalizeReceiptId } = fixture;
      const recovery = { generationId: receipt.generationId, stage: receipt.stage };
      const before = await readFinalization(database, fixture);
      expect(before).toMatchObject([
        {
          generationState: 'PENDING',
          readyReceiptId: null,
          consumed: false,
          ready: false,
          factEligible: true,
          fenceLive: true,
          outboxLeaseLive: true,
          sessionState: 'VERIFIED',
          intentState: 'PENDING',
          fenceState: 'ACTIVE',
          operationState: 'PENDING',
          workStatus: 'PROOF_READY',
          outboxStatus: 'LEASED',
        },
      ]);
      const identity = {
        generationId: receipt.generationId,
        stage: 'FINALIZE',
        contentRef: reference.contentRef,
        expectedVersion: '1',
        contentVersion: '1',
        activeRef: previous.reference.contentRef,
        sessionId: receipt.sessionId,
        finalizeReceiptId,
        proofReceiptId: finalizeReceiptId,
        outboxId: receipt.outboxId,
        receiptId: receipt.receiptId,
        operationKey: receipt.operationKey,
        fenceToken: String(receipt.fenceToken),
        attempt: receipt.attempt,
        authorityExact: true,
        factExact: true,
        factVerified: true,
        proofStatus: 'VERIFIED',
        proofCount: 1,
        byteCount: 1,
        exactBytes: true,
        sha256: MDI003_PDF_FIXTURE.sha256,
        byteLength: MDI003_PDF_FIXTURE.byteLength,
        retryAt: null,
        workTerminalReason: null,
        outboxTerminalReason: null,
      };
      expect(before).toMatchObject([identity]);
      // Initial recovery activates the pending worker receipt and retires its original token.
      const workBefore = await readWorkHistory(database, receipt.generationId);
      expect(workBefore).toEqual([
        { id: expect.any(String), status: 'RETRY', fenceToken: '1', attempt: 1 },
        {
          id: receipt.receiptId,
          status: 'PROOF_READY',
          fenceToken: String(receipt.fenceToken),
          attempt: receipt.attempt,
        },
      ]);
      const probesBefore = await readProbes(database, receipt.generationId);
      expect(probesBefore).toEqual([
        expect.objectContaining({
          ...recovery,
          receiptId: receipt.receiptId,
          outboxId: receipt.outboxId,
          operationKey: receipt.operationKey,
          fenceToken: String(receipt.fenceToken),
          attempt: receipt.attempt,
          outcome: 'EXACT',
          observedAt: expect.any(Date),
        }),
      ]);

      const monitor: Monitor = {
        beforeProbe: testLatch(),
        afterGenerationLock: testLatch(),
        beforeObservation: testLatch(),
        statements: [],
        failures: [],
        transactions: { READY: [], recovery: [] },
      };
      const readySpy = instrument(database.source, 'READY', lead, fixture, monitor);
      const recoverySpy = instrument(recoverySource, 'recovery', lead, fixture, monitor);
      const record = (): Promise<MediaRecordFileReadyResult> =>
        recorder.recordReady({ generationId: receipt.generationId, finalizeReceiptId });
      const recover = (): Promise<MediaFileEffectRecoveryResult> =>
        recoveredEffects.recover(recovery);
      const started: Promise<unknown>[] = [];
      try {
        const first = lead === 'READY' ? record() : recover();
        started.push(first);
        const gate = lead === 'READY' ? monitor.afterGenerationLock : monitor.beforeProbe;
        await awaitTestLatch(gate, first);
        const holder = monitor.transactions[lead].at(-1);
        if (holder === undefined) throw new Error('Expected the leader to hold a PostgreSQL lock.');
        const second = lead === 'READY' ? recover() : record();
        started.push(second);
        const blocked = await awaitBlocked(database, monitor, lead, holder);
        gate.release();

        const ready = await (lead === 'READY' ? first : second);
        const beforeObservation = lead === 'recovery' && monitor.failures.length === 0;
        if (beforeObservation) {
          await awaitTestLatch(monitor.beforeObservation, first);
        }
        const intermediateProbes = await readProbes(database, receipt.generationId);
        monitor.beforeObservation.release();
        const recovered = await (lead === 'READY' ? second : first);
        process.stdout.write(
          `${JSON.stringify({
            lead,
            version,
            generationId: receipt.generationId,
            blocked,
            ready: ready.kind,
            recovery: recovered.kind,
            driverFailures: monitor.failures,
            transactions: monitor.transactions,
            probesBefore: probesBefore.length,
            probesAfterRace: intermediateProbes.length,
          })}\n`,
        );

        expect(monitor.failures).toEqual([]);
        expect(blocked.statement).toBe('session lock');
        expect(monitor.transactions.READY).toHaveLength(1);
        expect(monitor.transactions.recovery).toHaveLength(lead === 'READY' ? 1 : 3);
        expect(ready).toEqual({ kind: 'RECORDED', reference });
        expect(recovered).toEqual(
          lead === 'READY' ? { kind: 'RECOVERED', receipt } : { kind: 'STALE_OR_CONFLICT' },
        );
        expect(intermediateProbes.slice(0, probesBefore.length)).toEqual(probesBefore);
        expect(intermediateProbes.slice(probesBefore.length)).toEqual(
          lead === 'READY'
            ? []
            : [
                expect.objectContaining({
                  ...recovery,
                  outboxId: receipt.outboxId,
                  receiptId: receipt.receiptId,
                  operationKey: receipt.operationKey,
                  fenceToken: String(receipt.fenceToken),
                  attempt: receipt.attempt,
                  outcome: 'PENDING',
                  observedAt: null,
                }),
              ],
        );
        expect(await readFinalization(database, fixture)).toMatchObject([
          {
            ...identity,
            generationState: 'READY',
            readyReceiptId: finalizeReceiptId,
            consumed: true,
            ready: true,
            factEligible: false,
            factCommitted: true,
            sessionState: 'CONSUMED',
            intentState: 'COMPLETED',
            fenceState: 'COMPLETED',
            operationState: 'PENDING',
            workStatus: 'PROOF_READY',
            outboxStatus: 'LEASED',
          },
        ]);
        expect(await readWorkHistory(database, receipt.generationId)).toEqual(workBefore);
      } finally {
        monitor.afterGenerationLock.release();
        monitor.beforeProbe.release();
        monitor.beforeObservation.release();
        try {
          await Promise.allSettled(started);
        } finally {
          readySpy.mockRestore();
          recoverySpy.mockRestore();
        }
      }

      const probesAfterRace = await readProbes(database, receipt.generationId);
      expect(probesAfterRace).toHaveLength(probesBefore.length + (lead === 'READY' ? 0 : 1));
      if (lead === 'recovery') {
        expect(probesAfterRace.at(-1)).toMatchObject({ outcome: 'PENDING', observedAt: null });
      }
      await expect(recoveredEffects.recover(recovery)).resolves.toEqual({
        kind: 'RECOVERED',
        receipt,
      });
      await expect(recoveredEffects.consume(receipt)).resolves.toEqual({
        kind: 'COMPLETED',
        receipt,
        ready: { kind: 'REPLAY', reference },
      });
      const raw = new TypeOrmMediaFileEffectsRepository(recoverySource, fixtureIngress);
      await expect(raw.acknowledgeReady(receipt)).resolves.toBe(true);
      await expect(recoveredEffects.recover(recovery)).resolves.toEqual({
        kind: 'TERMINAL',
        receipt,
      });
      await expect(recoveredEffects.consume(receipt)).resolves.toEqual({
        kind: 'COMPLETED',
        receipt,
      });
      expect(await readFinalization(database, fixture)).toMatchObject([
        {
          ...identity,
          generationState: 'READY',
          readyReceiptId: finalizeReceiptId,
          consumed: true,
          ready: true,
          factEligible: false,
          factCommitted: true,
          sessionState: 'CONSUMED',
          intentState: 'COMPLETED',
          fenceState: 'COMPLETED',
          operationState: 'COMPLETED',
          workStatus: 'COMPLETED',
          outboxStatus: 'COMPLETED',
          workCompleted: true,
          outboxCompleted: true,
        },
      ]);
      expect(await readProbes(database, receipt.generationId)).toEqual(probesAfterRace);
      expect(await readWorkHistory(database, receipt.generationId)).toEqual(
        workBefore.map((row) =>
          row.id === receipt.receiptId ? { ...row, status: 'COMPLETED' } : row,
        ),
      );
    },
  );
});

async function prepareProof(
  database: MediaTestDatabase,
  draft: BindingCourse,
  version: number,
): Promise<Fixture> {
  const reservation = await database.source.transaction(async (manager) => {
    const admitted = await readAdmittedFixture(manager, database, draft);
    return TypeOrmMediaImmutableContentFactory.withAdmittedTransaction(
      manager,
      admitted,
    ).reserveFile({
      idempotencyKey: randomUUID(),
      kind: 'PDF',
      expectedPresentationVersion: version,
      expectedSha256: MDI003_PDF_FIXTURE.sha256,
      expectedByteLength: MDI003_PDF_FIXTURE.byteLength,
      expiresAt: new Date(Date.now() + 600_000),
    });
  });
  if (reservation.kind !== 'CREATED')
    throw new Error(`Expected a fresh file reservation, got ${reservation.kind}.`);
  const { reference, sessionId, initialIntentId } = reservation;
  const { generationId } = reference;
  const effects = new TypeOrmMediaFileEffectsFactory(database.source, fixtureIngress);
  const enqueued = await effects.enqueueReservedFile({
    generationId,
    initialIntentId,
    sessionId,
    kind: 'PDF',
    body: Readable.from([MDI003_PDF_FIXTURE.bytes]),
  });
  if (enqueued.kind !== 'ENQUEUED')
    throw new Error(`Expected ALLOCATE enqueue, got ${enqueued.kind}.`);
  await expect(effects.consume(enqueued.receipt)).resolves.toEqual({
    kind: 'COMPLETED',
    receipt: enqueued.receipt,
  });
  const write = await effects.recover({ generationId, stage: 'WRITE' });
  if (write.kind !== 'RECOVERED') throw new Error(`Expected WRITE recovery, got ${write.kind}.`);
  await expect(effects.consume(write.receipt)).resolves.toEqual({
    kind: 'COMPLETED',
    receipt: write.receipt,
  });
  const finalize = await effects.recover({ generationId, stage: 'FINALIZE' });
  if (finalize.kind !== 'RECOVERED')
    throw new Error(`Expected FINALIZE recovery, got ${finalize.kind}.`);
  const raw = new TypeOrmMediaFileEffectsRepository(database.source, fixtureIngress);
  const proof = await raw.consumeWithoutReady(finalize.receipt);
  if (proof.kind !== 'FINALIZE_COMMITTED')
    throw new Error(`Expected durable FINALIZE proof, got ${proof.kind}.`);
  return { reference, receipt: finalize.receipt, finalizeReceiptId: proof.finalizeReceiptId };
}

function instrument(
  source: DataSource,
  side: Participant,
  lead: Participant,
  fixture: Fixture,
  monitor: Monitor,
): jest.SpyInstance {
  const createRunner = source.createQueryRunner.bind(source);
  return jest.spyOn(source, 'createQueryRunner').mockImplementation((mode) => {
    const runner = createRunner(mode);
    const target: QueryTarget = runner;
    const query = target.query.bind(target);
    let pid = 0;
    jest
      .spyOn(target, 'query')
      .mockImplementation(async (...args: QueryArguments): Promise<unknown> => {
        const [sql, params = []] = args;
        if (sql === 'START TRANSACTION') {
          if (
            side === 'recovery' &&
            lead === 'recovery' &&
            monitor.transactions.recovery.length === 2
          ) {
            await monitor.beforeObservation.pause();
          }
          const result = await query(...args);
          const rows: unknown = await query('SELECT pg_backend_pid() AS pid');
          const backend: unknown = Array.isArray(rows) ? rows[0] : undefined;
          if (
            backend === null ||
            typeof backend !== 'object' ||
            !('pid' in backend) ||
            typeof backend.pid !== 'number'
          ) {
            throw new Error('Missing PostgreSQL PID.');
          }
          pid = backend.pid;
          monitor.transactions[side].push(pid);
          await query("SET LOCAL lock_timeout = '8s'");
          await query("SET LOCAL statement_timeout = '12s'");
          return result;
        }
        const statement = classify(sql, params, fixture.receipt.generationId);
        if (statement === 'probe insert' && lead === 'recovery') await monitor.beforeProbe.pause();
        if (statement !== undefined)
          monitor.statements.push({ side, pid, sql, statement, finished: false });
        let result: unknown;
        try {
          result = await query(...args);
        } catch (error: unknown) {
          // Capture the actual PostgreSQL failure before the application's outcome mapping.
          const driver: SqlState | undefined =
            error instanceof QueryFailedError ? error.driverError : undefined;
          monitor.failures.push({
            side,
            pid,
            statement,
            code: driver?.code,
            detail: driver?.detail,
            where: driver?.where,
          });
          throw error;
        }
        if (statement !== undefined)
          monitor.statements.push({ side, pid, sql, statement, finished: true });
        if (statement === 'generation lock' && lead === 'READY')
          await monitor.afterGenerationLock.pause();
        return result;
      });
    return runner;
  });
}

function classify(
  sql: string,
  params: readonly unknown[],
  generationId: string,
): ContestedStatement | undefined {
  if (params[0] === generationId && /media_upload_sessions .*FOR UPDATE/isu.test(sql))
    return 'session lock';
  if (params[0] === generationId && /FOR UPDATE OF g\s*$/u.test(sql)) return 'generation lock';
  if (
    params[3] === generationId &&
    params[4] === 'FINALIZE' &&
    /INSERT INTO .*\.media_file_effect_recovery_probes/u.test(sql)
  )
    return 'probe insert';
  return undefined;
}

async function awaitBlocked(
  database: MediaTestDatabase,
  monitor: Monitor,
  lead: Participant,
  holder: number,
): Promise<Contention> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const waiter = monitor.transactions[lead === 'READY' ? 'recovery' : 'READY'].at(-1);
    if (waiter !== undefined) {
      expect(waiter).not.toBe(holder);
      const [activity] = await database.observer.query<LockActivity[]>(
        `SELECT query, pg_blocking_pids(pid) AS blockers, wait_event AS wait
           FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock'`,
        [waiter],
      );
      const waiting = monitor.statements.findLast(
        (trace) => trace.pid === waiter && !trace.finished && trace.sql === activity?.query,
      );
      if (activity?.blockers.includes(holder) && waiting !== undefined) {
        return { waiter, blocker: holder, statement: waiting.statement, wait: activity.wait };
      }
    }
    await delay(20);
  }
  throw new Error(`PostgreSQL did not observe the expected same-file wait behind ${lead}.`);
}

function readProbes(database: MediaTestDatabase, generationId: string): Promise<RecoveryProbe[]> {
  return database.observer.query<RecoveryProbe[]>(
    `SELECT id, receipt_id AS "receiptId", outbox_id AS "outboxId", generation_id AS "generationId",
            stage, operation_key AS "operationKey", fence_token AS "fenceToken", attempt,
            outcome, observed_at AS "observedAt"
       FROM ${database.schema}.media_file_effect_recovery_probes
      WHERE generation_id=$1 AND stage='FINALIZE' ORDER BY created_at, id`,
    [generationId],
  );
}

function readWorkHistory(
  database: MediaTestDatabase,
  generationId: string,
): Promise<WorkReceipt[]> {
  return database.observer.query<WorkReceipt[]>(
    `SELECT id, status, fence_token AS "fenceToken", attempt
       FROM ${database.schema}.media_file_effect_work_receipts
      WHERE generation_id=$1 AND stage='FINALIZE' ORDER BY attempt, fence_token`,
    [generationId],
  );
}

function readFinalization(database: MediaTestDatabase, fixture: Fixture): Promise<unknown[]> {
  const { schema } = database;
  return database.observer.query<unknown[]>(
    `SELECT g.id AS "generationId", g.state AS "generationState", g.content_ref AS "contentRef",
            g.expected_content_version AS "expectedVersion", g.ready_receipt_id AS "readyReceiptId",
            g.ready_at IS NOT NULL AS ready, pointer.active_ref AS "activeRef",
            pointer.content_version AS "contentVersion", session.id AS "sessionId",
            session.state AS "sessionState", intent.state AS "intentState", fence.state AS "fenceState",
            fence.state='ACTIVE' AND fence.expires_at > clock_timestamp() AS "fenceLive",
            operation.state AS "operationState", outbox.status AS "outboxStatus", work.status AS "workStatus",
            outbox.leased_until > clock_timestamp() AS "outboxLeaseLive",
            work.completed_at IS NOT NULL AS "workCompleted", outbox.completed_at IS NOT NULL AS "outboxCompleted",
            outbox.retry_at AS "retryAt", work.terminal_reason AS "workTerminalReason",
            outbox.terminal_reason AS "outboxTerminalReason", outbox.id AS "outboxId", work.id AS "receiptId",
            operation.operation_key AS "operationKey", fence.token AS "fenceToken", fence.attempt, work.stage,
            work.finalize_receipt_id AS "finalizeReceiptId", proof.id AS "proofReceiptId", proof.status AS "proofStatus",
            proof.consumed_at IS NOT NULL AS consumed, fact.exact AS "factExact", fact.verified AS "factVerified",
            fact.eligible AS "factEligible", fact.committed AS "factCommitted",
            bytes.bytes=$3 AS "exactBytes", bytes.sha256, bytes.byte_length AS "byteLength",
            (SELECT count(*)::int FROM ${schema}.media_file_finalize_facts f WHERE f.generation_id=g.id) AS "proofCount",
            (SELECT count(*)::int FROM ${schema}.media_file_effect_bytes b WHERE b.generation_id=g.id) AS "byteCount",
            (fence.intent_id=intent.id AND operation.intent_id=intent.id AND proof.intent_id=intent.id
              AND intent.session_id=session.id AND proof.session_id=session.id AND work.session_id=session.id
              AND outbox.session_id=session.id AND operation.session_id=session.id AND work.outbox_id=outbox.id
              AND outbox.operation_id=operation.id AND work.operation_key=operation.operation_key
              AND outbox.operation_key=operation.operation_key AND bytes.operation_key=operation.predecessor_operation_key
              AND work.fence_token=fence.token AND proof.fence_token=fence.token AND outbox.fence_token=fence.token
              AND work.attempt=fence.attempt AND outbox.attempt=fence.attempt) AS "authorityExact"
       FROM ${schema}.media_immutable_content g
       JOIN ${schema}.media_presentation_pointers pointer USING (course_id, stable_lesson_id)
       JOIN ${schema}.media_upload_sessions session ON session.generation_id=g.id
       JOIN ${schema}.media_effect_intents intent ON intent.generation_id=g.id AND intent.stage='FINALIZE'
       JOIN ${schema}.media_stage_fences fence ON fence.generation_id=g.id AND fence.stage='FINALIZE'
       JOIN ${schema}.media_file_effect_operations operation ON operation.generation_id=g.id AND operation.stage='FINALIZE'
       JOIN ${schema}.media_file_effect_outbox outbox ON outbox.generation_id=g.id AND outbox.stage='FINALIZE'
       JOIN ${schema}.media_file_effect_work_receipts work ON work.generation_id=g.id AND work.stage='FINALIZE' AND work.id=$2
       JOIN ${schema}.media_finalize_receipts proof ON proof.generation_id=g.id AND proof.stage='FINALIZE'
       JOIN ${schema}.media_file_finalize_facts fact ON fact.receipt_id=proof.id
       JOIN ${schema}.media_file_effect_bytes bytes ON bytes.generation_id=g.id
      WHERE g.id=$1`,
    [fixture.receipt.generationId, fixture.receipt.receiptId, MDI003_PDF_FIXTURE.bytes],
  );
}
