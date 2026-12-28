import { createHash, randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';

import { QueryFailedError, type DataSource, type EntityManager } from 'typeorm';

import { isUuid } from '#shared/validation/uuid.validation';
import type { Nullable, Optional } from '#shared/types/absence.types';
import type {
  MediaFileEffectRecoveryRequest,
  MediaFileEffectRecoveryResult,
  MediaFileEffectStage,
  MediaFileEffectsConsumeResult,
  MediaFileEffectsDispatchReceipt,
  MediaFileEffectsEnqueueRequest,
  MediaFileEffectsEnqueueResult,
} from '../../application/contracts/media-file-effects.contracts';
import type { MediaFileKind } from '../../application/contracts/media-source.contracts';
import type { MediaFileEffectsConsumeRawResult } from '../../application/interfaces/media-file-effects.persistence';
import type {
  MediaFinalizationReservationResult,
  MediaSourceIngressPort,
} from '../../application/interfaces/media-source-ingress.port';
import { MediaFileEffectsService } from '../../application/services/media-file-effects.service';
import { TypeOrmMediaImmutableContentFactory } from './typeorm-media-immutable-content.factory';
import { mediaPostgresSchema } from './media-postgres-schema';

interface SourceExpectationRow {
  readonly intent_id: string;
  readonly staging_identity: string;
  readonly final_object_identity: string;
  readonly expected_sha256: string;
  readonly expected_byte_length: number;
  readonly expected_content_version: number;
  readonly correlation_id: string;
  readonly payload_version: number;
  readonly content_kind: 'VIDEO' | 'PDF';
}

interface ReceiptRow {
  readonly outbox_id: string;
  readonly receipt_id: string;
  readonly generation_id: string;
  readonly session_id: string;
  readonly stage: MediaFileEffectStage;
  readonly operation_key: string;
  readonly fence_token: string;
  readonly attempt: number;
  readonly status?: string;
  readonly outbox_status?: string;
  readonly receipt_status?: string;
  readonly outbox_authority_active?: boolean;
  readonly fence_authority_active?: boolean;
  readonly finalize_receipt_id?: Optional<Nullable<string>>;
}

interface SourceRow {
  readonly source_identity: string;
  readonly sha256: string;
  readonly byte_length: number;
  readonly bytes: Buffer;
}

interface AllocateAdmission {
  readonly receipt: MediaFileEffectsDispatchReceipt;
  readonly sourcePersisted: boolean;
}

const ADAPTER_IDENTITY = 'postgres-bytea/v1';
const EFFECT_LEASE_MS = 30_000;
const RETRY_DELAYS_MS: readonly [number, number] = [5_000, 10_000];

type MediaFileEffectTerminalReason =
  'CAPABILITY_UNAVAILABLE' | 'MISMATCH' | 'RETRY_EXHAUSTED' | 'SOURCE_UNAVAILABLE' | 'UNCERTAINTY';

/** Only an explicitly classified temporary adapter/database condition may consume a retry attempt. */
export class MediaFileEffectsTransientError extends Error {}

/**
 * Private composition for the MDI-003 graph. It is intentionally not registered as an HTTP
 * provider: callers must already hold an MDI-001 committed reservation.
 */
/** SQL and PostgreSQL BYTEA owner; it does not call the readiness recorder. */
export class TypeOrmMediaFileEffectsRepository {
  public constructor(
    private readonly dataSource: DataSource,
    private readonly ingress: MediaSourceIngressPort,
    private readonly now: () => Date = () => new Date(),
  ) {}

  public async enqueueReservedFile(
    input: MediaFileEffectsEnqueueRequest,
  ): Promise<MediaFileEffectsEnqueueResult> {
    if (!isUuid(input.generationId) || !isUuid(input.sessionId) || !isUuid(input.initialIntentId)) {
      return { kind: 'INVALID' };
    }
    try {
      // MDI-001 reservation is committed before raw ingress is opened. No transaction spans I/O.
      const expected = await this.readExpected(input);
      if (expected === null || expected.content_kind !== input.kind)
        return { kind: 'STALE_OR_CONFLICT' };
      const admitted = await this.dataSource.transaction((manager) =>
        this.admitAllocateBeforeIngress(manager, input, expected),
      );
      if (admitted === null) return { kind: 'STALE_OR_CONFLICT' };
      if (admitted.sourcePersisted) return { kind: 'REPLAY', receipt: admitted.receipt };
      const reservation = await this.reserveForFinalization(
        input.kind,
        expected.expected_byte_length,
      );
      if (reservation.kind === 'BUSY') {
        // The raw stream is still untouched. Its committed reservation may lawfully be resubmitted
        // after the durable retry delay under the new fence/attempt lineage.
        await this.scheduleRetry(admitted.receipt);
        return { kind: 'UNAVAILABLE' };
      }
      if (reservation.kind === 'UNAVAILABLE') {
        await this.terminalizeIngressAdmission(admitted.receipt, 'CAPABILITY_UNAVAILABLE');
        return { kind: 'UNAVAILABLE' };
      }
      try {
        let bytes: Buffer;
        try {
          const validated = await reservation.reservation.validate(
            input.body,
            {
              kind: input.kind,
              byteLength: expected.expected_byte_length,
              sha256: expected.expected_sha256,
            },
            AbortSignal.timeout(EFFECT_LEASE_MS),
          );
          if (validated.kind !== 'ok') {
            await this.terminalizeIngressAdmission(
              admitted.receipt,
              validated.reason === 'UNAVAILABLE' ? 'SOURCE_UNAVAILABLE' : 'MISMATCH',
            );
            return validated.reason === 'UNAVAILABLE'
              ? { kind: 'UNAVAILABLE' }
              : { kind: 'STALE_OR_CONFLICT' };
          }
          bytes = await readBounded(
            reservation.reservation.openReadStream(),
            expected.expected_byte_length,
          );
          if (
            sha256(bytes) !== expected.expected_sha256 ||
            bytes.length !== expected.expected_byte_length
          ) {
            await this.terminalizeIngressAdmission(admitted.receipt, 'MISMATCH');
            return { kind: 'STALE_OR_CONFLICT' };
          }
        } catch {
          await this.terminalizeIngressAdmission(admitted.receipt, 'SOURCE_UNAVAILABLE');
          return { kind: 'UNAVAILABLE' };
        }
        const receipt = await this.dataSource.transaction((manager) =>
          this.persistAllocatedSource(manager, input, expected, admitted.receipt, bytes),
        );
        return receipt === null ? { kind: 'STALE_OR_CONFLICT' } : { kind: 'ENQUEUED', receipt };
      } finally {
        // If source persistence already committed, a later spool-cleanup failure reaches the
        // outer UNAVAILABLE boundary but never terminalizes that durable verified source.
        await reservation.reservation.release();
      }
    } catch {
      return { kind: 'UNAVAILABLE' };
    }
  }

  public async consumeWithoutReady(
    receipt: MediaFileEffectsDispatchReceipt,
  ): Promise<MediaFileEffectsConsumeRawResult> {
    try {
      return await this.dataSource.transaction((manager) =>
        this.consumeInTransaction(manager, receipt),
      );
    } catch (error: unknown) {
      return isTransientEffectError(error) ? this.scheduleRetry(receipt) : { kind: 'UNAVAILABLE' };
    }
  }

  public async recover(
    input: MediaFileEffectRecoveryRequest,
  ): Promise<MediaFileEffectRecoveryResult> {
    if (!isUuid(input.generationId)) return { kind: 'STALE_OR_CONFLICT' };
    try {
      const result = await this.dataSource.transaction(async (manager) => {
        const receipt = await this.recoverInTransaction(manager, input);
        if (receipt !== null) return { kind: 'PROBE' as const, receipt };
        const postRecorder = await findPostRecorderRecovery(
          manager,
          mediaPostgresSchema(manager),
          input,
        );
        if (postRecorder !== null) return { kind: 'POST_RECORDER' as const, receipt: postRecorder };
        const terminal = await findTerminalReceipt(manager, mediaPostgresSchema(manager), input);
        return terminal === null ? null : { kind: 'TERMINAL' as const, receipt: terminal };
      });
      if (result === null) return { kind: 'STALE_OR_CONFLICT' };
      if (result.kind === 'TERMINAL') return result;
      if (result.kind === 'POST_RECORDER') return { kind: 'RECOVERED', receipt: result.receipt };
      const probeId = await this.dataSource.transaction(async (manager) => {
        const schema = mediaPostgresSchema(manager);
        const current = await lockReceipt(manager, schema, result.receipt);
        return current === null ? null : beginRecoveryProbe(manager, schema, current);
      });
      if (probeId === null) return { kind: 'STALE_OR_CONFLICT' };
      let recovered: Nullable<
        | {
            readonly kind: 'RECOVERED' | 'TERMINAL';
            readonly receipt: MediaFileEffectsDispatchReceipt;
          }
        | { readonly kind: 'UNAVAILABLE' }
      >;
      try {
        recovered = await this.dataSource.transaction(async (manager) => {
          const schema = mediaPostgresSchema(manager);
          const current = await lockReceipt(manager, schema, result.receipt);
          if (
            current === null ||
            !(await isPendingRecoveryProbe(manager, schema, probeId, current))
          )
            return null;
          const outcome = await observeRecoveryProbe(manager, schema, current, probeId);
          if (outcome === 'EXACT' || (current.stage === 'WRITE' && outcome === 'TARGET_ABSENT')) {
            return { kind: 'RECOVERED' as const, receipt: result.receipt };
          }
          if (outcome === 'UNCERTAINTY') return { kind: 'UNAVAILABLE' as const };
          const reason = terminalReasonForProbe(outcome);
          if (
            reason === null ||
            !(await terminalizeCurrent(manager, schema, result.receipt, reason))
          )
            return null;
          return { kind: 'TERMINAL' as const, receipt: result.receipt };
        });
      } catch (error: unknown) {
        if (!isTransientEffectError(error)) throw error;
        const retained = await this.retainRecoveryUncertainty(result.receipt, probeId);
        return retained === 'STALE_OR_CONFLICT'
          ? { kind: 'STALE_OR_CONFLICT' }
          : { kind: 'UNAVAILABLE' };
      }
      return recovered === null ? { kind: 'STALE_OR_CONFLICT' } : recovered;
    } catch {
      return { kind: 'UNAVAILABLE' };
    }
  }

  public async acknowledgeReady(input: MediaFileEffectsDispatchReceipt): Promise<boolean> {
    try {
      return await this.dataSource.transaction(async (manager) => {
        const schema = mediaPostgresSchema(manager);
        const current = await lockPostRecorderProof(manager, schema, input);
        if (
          current === null ||
          current.finalize_receipt_id === undefined ||
          current.finalize_receipt_id === null
        ) {
          // Another ordinary duplicate may have completed this exact FINALIZE acknowledgement while
          // this caller waited on its proof row. That completion is the only idempotent replay.
          return input.stage === 'FINALIZE' && (await findCompletedReceipt(manager, schema, input));
        }
        await manager.query(
          `UPDATE ${schema}.media_file_effect_work_receipts
           SET status='COMPLETED',completed_at=clock_timestamp() WHERE id=$1 AND status='PROOF_READY'`,
          [input.receiptId],
        );
        await manager.query(
          `UPDATE ${schema}.media_file_effect_outbox
           SET status='COMPLETED',completed_at=clock_timestamp() WHERE id=$1 AND status='LEASED'`,
          [input.outboxId],
        );
        await manager.query(
          `UPDATE ${schema}.media_file_effect_operations SET state='COMPLETED'
           WHERE generation_id=$1 AND stage='FINALIZE' AND state='PENDING'`,
          [input.generationId],
        );
        return true;
      });
    } catch {
      return false;
    }
  }

  /**
   * Raw ingress is not durable replay input. It cannot leave a committed ALLOCATE receipt
   * indefinitely leased after permanent refusal, unavailable reservation, or read failure.
   * Finite retry remains for effects after a verified source has been committed.
   */
  private async terminalizeIngressAdmission(
    receipt: MediaFileEffectsDispatchReceipt,
    reason: MediaFileEffectTerminalReason,
  ): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const schema = mediaPostgresSchema(manager);
      const current = await lockReceipt(manager, schema, receipt);
      if (current === null) return;
      await terminalizeCurrent(manager, schema, receipt, reason);
    });
  }

  private async reserveForFinalization(
    kind: MediaFileKind,
    byteLength: number,
  ): Promise<MediaFinalizationReservationResult> {
    if (this.ingress.reserveForFinalization !== undefined)
      return this.ingress.reserveForFinalization(kind, byteLength);
    const reservation = await this.ingress.reserve(kind, byteLength);
    return reservation === null ? { kind: 'UNAVAILABLE' } : { kind: 'RESERVED', reservation };
  }

  /**
   * A transient PostgreSQL failure can make an otherwise exact probe observation unknowable.
   * The probe row was committed before observation, so a fresh transaction may retain that
   * uncertainty without advancing the current receipt or touching source, target, or READY.
   */
  private async retainRecoveryUncertainty(
    receipt: MediaFileEffectsDispatchReceipt,
    probeId: string,
  ): Promise<'RETAINED' | 'STALE_OR_CONFLICT' | 'UNAVAILABLE'> {
    try {
      return await this.dataSource.transaction(async (manager) => {
        const schema = mediaPostgresSchema(manager);
        const current = await lockReceipt(manager, schema, receipt);
        if (current === null || !(await isPendingRecoveryProbe(manager, schema, probeId, current)))
          return 'STALE_OR_CONFLICT' as const;
        const updated = await manager.query<{ id: string }[]>(
          `WITH updated AS (
             UPDATE ${schema}.media_file_effect_recovery_probes
             SET outcome='UNCERTAINTY',observed_at=clock_timestamp()
             WHERE id=$1 AND outbox_id=$2 AND receipt_id=$3 AND generation_id=$4
               AND fence_token=$5 AND attempt=$6 AND outcome='PENDING'
             RETURNING id
           ) SELECT id FROM updated`,
          [
            probeId,
            receipt.outboxId,
            receipt.receiptId,
            receipt.generationId,
            receipt.fenceToken,
            receipt.attempt,
          ],
        );
        return updated.length === 1 ? 'RETAINED' : 'STALE_OR_CONFLICT';
      });
    } catch {
      return 'UNAVAILABLE';
    }
  }

  private async readExpected(
    input: MediaFileEffectsEnqueueRequest,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<Nullable<SourceExpectationRow>> {
    const schema = mediaPostgresSchema(manager);
    const [row] = await manager.query<SourceExpectationRow[]>(
      `SELECT i.id AS intent_id,i.staging_identity,i.final_object_identity,i.expected_sha256,i.expected_byte_length,
              i.expected_content_version,i.correlation_id,i.payload_version,c.content_kind
       FROM ${schema}.media_immutable_content c
       JOIN ${schema}.media_upload_sessions s ON s.generation_id = c.id AND s.id = $2
       JOIN ${schema}.media_effect_intents i ON i.generation_id = c.id AND i.id = $3 AND i.stage = 'ALLOCATE'
       WHERE c.id = $1 AND c.state = 'PENDING' AND s.state = 'OPEN'
         AND s.expires_at > clock_timestamp() AND i.state = 'PENDING'`,
      [input.generationId, input.sessionId, input.initialIntentId],
    );
    return row ?? null;
  }

  private async persistAllocatedSource(
    manager: EntityManager,
    input: MediaFileEffectsEnqueueRequest,
    expected: SourceExpectationRow,
    receipt: MediaFileEffectsDispatchReceipt,
    bytes: Buffer,
  ): Promise<Nullable<MediaFileEffectsDispatchReceipt>> {
    const schema = mediaPostgresSchema(manager);
    const sourceIdentity = `postgres-source/${input.generationId}`;
    const key = operationKey(
      input.generationId,
      input.sessionId,
      'ALLOCATE',
      sourceIdentity,
      expected,
    );
    const current = await lockReceipt(manager, schema, receipt);
    if (current === null || receipt.operationKey !== key) return null;
    const verified = await this.readExpected(input, manager);
    if (
      verified === null ||
      operationKey(input.generationId, input.sessionId, 'ALLOCATE', sourceIdentity, verified) !==
        key
    )
      return null;
    // The exact operation/outbox/receipt is committed before ingress opens. This second transaction
    // revalidates its current lease before the durable source byte mutation.
    await manager.query(
      `INSERT INTO ${schema}.media_file_effect_sources
       (generation_id, session_id, source_identity, adapter_identity, sha256, byte_length, bytes)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (generation_id) DO NOTHING`,
      [
        input.generationId,
        input.sessionId,
        sourceIdentity,
        ADAPTER_IDENTITY,
        expected.expected_sha256,
        expected.expected_byte_length,
        bytes,
      ],
    );
    const [source] = await manager.query<SourceRow[]>(
      `SELECT source_identity,sha256,byte_length,bytes FROM ${schema}.media_file_effect_sources
       WHERE generation_id=$1 FOR UPDATE`,
      [input.generationId],
    );
    return source !== undefined &&
      source.source_identity === sourceIdentity &&
      source.sha256 === expected.expected_sha256 &&
      source.byte_length === expected.expected_byte_length &&
      source.bytes.equals(bytes) &&
      sha256(source.bytes) === expected.expected_sha256
      ? receipt
      : null;
  }

  private async admitAllocateBeforeIngress(
    manager: EntityManager,
    input: MediaFileEffectsEnqueueRequest,
    expected: SourceExpectationRow,
  ): Promise<Nullable<AllocateAdmission>> {
    const schema = mediaPostgresSchema(manager);
    await lockBase(manager, schema, input.generationId, input.sessionId, 'ALLOCATE');
    const sourceIdentity = `postgres-source/${input.generationId}`;
    const key = operationKey(
      input.generationId,
      input.sessionId,
      'ALLOCATE',
      sourceIdentity,
      expected,
    );
    const verified = await this.readExpected(input, manager);
    if (
      verified === null ||
      operationKey(input.generationId, input.sessionId, 'ALLOCATE', sourceIdentity, verified) !==
        key
    )
      return null;
    const [fence] = await manager.query<{ token: string; attempt: number; state: string }[]>(
      `SELECT token,attempt,state FROM ${schema}.media_stage_fences
       WHERE generation_id=$1 AND stage='ALLOCATE' FOR UPDATE`,
      [input.generationId],
    );
    if (fence !== undefined && fence.state === 'COMPLETED') return null;
    if (fence === undefined) {
      await manager.query(
        `INSERT INTO ${schema}.media_stage_fences
         (generation_id,stage,intent_id,token,attempt,expires_at,state)
         VALUES ($1,'ALLOCATE',$2,1,1,clock_timestamp()+interval '30 seconds','ACTIVE')`,
        [input.generationId, input.initialIntentId],
      );
    }
    const existing = await findReceipt(manager, schema, input.generationId, 'ALLOCATE');
    if (existing !== null) {
      if (existing.operation_key !== key) return null;
      const [source] = await manager.query<SourceRow[]>(
        `SELECT source_identity,sha256,byte_length,bytes FROM ${schema}.media_file_effect_sources
         WHERE generation_id=$1 FOR UPDATE`,
        [input.generationId],
      );
      if (source !== undefined) {
        const sourcePersisted =
          source.source_identity === sourceIdentity &&
          source.sha256 === expected.expected_sha256 &&
          source.byte_length === expected.expected_byte_length &&
          source.bytes.length === expected.expected_byte_length &&
          sha256(source.bytes) === expected.expected_sha256;
        return sourcePersisted ? { receipt: receiptFromRow(existing), sourcePersisted } : null;
      }
      if (existing.outbox_status === 'PENDING' && existing.receipt_status === 'PENDING') {
        const [resubmitted] = await manager.query<
          { readonly outbox_resumed: boolean; readonly receipt_resumed: boolean }[]
        >(
          `WITH current_fence AS (
             SELECT generation_id FROM ${schema}.media_stage_fences
             WHERE generation_id=$1 AND stage='ALLOCATE' AND token=$2 AND attempt=$3
               AND state='ACTIVE' AND expires_at > clock_timestamp() FOR UPDATE
           ), resumed_outbox AS (
             UPDATE ${schema}.media_file_effect_outbox
             SET status='LEASED',retry_at=NULL,leased_until=clock_timestamp()+interval '30 seconds'
             WHERE id=$4 AND status='PENDING' AND fence_token=$2 AND attempt=$3
               AND retry_at IS NOT NULL AND retry_at <= $5
               AND EXISTS (SELECT 1 FROM current_fence)
             RETURNING id
           ), resumed_receipt AS (
             UPDATE ${schema}.media_file_effect_work_receipts
             SET status='LEASED'
             WHERE id=$6 AND outbox_id=$4 AND fence_token=$2 AND attempt=$3 AND status='PENDING'
               AND EXISTS (SELECT 1 FROM resumed_outbox)
             RETURNING id
            ) SELECT EXISTS (SELECT 1 FROM resumed_outbox) AS outbox_resumed,
                     EXISTS (SELECT 1 FROM resumed_receipt) AS receipt_resumed`,
          [
            input.generationId,
            existing.fence_token,
            existing.attempt,
            existing.outbox_id,
            this.now(),
            existing.receipt_id,
          ],
        );
        if (resubmitted?.outbox_resumed === true && resubmitted.receipt_resumed !== true)
          throw new Error('ALLOCATE resubmission transition was incomplete.');
        if (resubmitted?.receipt_resumed !== true) {
          const [reissued] = await manager.query<
            {
              readonly reissued: boolean;
              readonly advanced_fence: boolean;
              readonly advanced_outbox: boolean;
              readonly retired_receipt: boolean;
            }[]
          >(
            `WITH advanced_fence AS (
               UPDATE ${schema}.media_stage_fences fence
               SET token=token+1,expires_at=clock_timestamp()+interval '30 seconds'
               WHERE fence.generation_id=$1 AND fence.stage='ALLOCATE' AND fence.token=$2
                 AND fence.attempt=$3 AND fence.state='ACTIVE' AND fence.expires_at <= clock_timestamp()
                 AND EXISTS (
                   SELECT 1 FROM ${schema}.media_file_effect_outbox outbox
                   JOIN ${schema}.media_file_effect_work_receipts receipt ON receipt.outbox_id=outbox.id
                     AND receipt.fence_token=outbox.fence_token AND receipt.attempt=outbox.attempt
                   WHERE outbox.id=$4 AND outbox.status='PENDING' AND outbox.fence_token=$2
                     AND outbox.attempt=$3 AND outbox.retry_at IS NOT NULL AND outbox.retry_at <= $5
                     AND receipt.id=$6 AND receipt.status='PENDING'
                 )
               RETURNING token,attempt
             ), advanced_outbox AS (
               UPDATE ${schema}.media_file_effect_outbox outbox
               SET status='LEASED',fence_token=fence.token,leased_until=clock_timestamp()+interval '30 seconds'
               FROM advanced_fence fence
               WHERE outbox.id=$4 AND outbox.status='PENDING' AND outbox.fence_token=$2
                 AND outbox.attempt=$3 AND outbox.retry_at IS NOT NULL AND outbox.retry_at <= $5
               RETURNING outbox.id,outbox.generation_id,outbox.session_id,outbox.stage,
                         outbox.operation_key,outbox.fence_token,outbox.attempt
             ), retired_receipt AS (
               UPDATE ${schema}.media_file_effect_work_receipts receipt
               SET status='RETRY',completed_at=clock_timestamp()
               WHERE receipt.id=$6 AND receipt.outbox_id=$4 AND receipt.fence_token=$2
                 AND receipt.attempt=$3 AND receipt.status='PENDING'
                 AND EXISTS (SELECT 1 FROM advanced_outbox)
               RETURNING receipt.id
             ), new_receipt AS (
               INSERT INTO ${schema}.media_file_effect_work_receipts
                 (id,outbox_id,generation_id,session_id,stage,operation_key,fence_token,attempt,status)
               SELECT $7,outbox.id,outbox.generation_id,outbox.session_id,outbox.stage,
                      outbox.operation_key,outbox.fence_token,outbox.attempt,'LEASED'
               FROM advanced_outbox outbox
               WHERE EXISTS (SELECT 1 FROM retired_receipt)
               RETURNING id
             ) SELECT EXISTS (SELECT 1 FROM new_receipt) AS reissued,
                      EXISTS (SELECT 1 FROM advanced_fence) AS advanced_fence,
                      EXISTS (SELECT 1 FROM advanced_outbox) AS advanced_outbox,
                      EXISTS (SELECT 1 FROM retired_receipt) AS retired_receipt`,
            [
              input.generationId,
              existing.fence_token,
              existing.attempt,
              existing.outbox_id,
              this.now(),
              existing.receipt_id,
              randomUUID(),
            ],
          );
          if (
            reissued?.advanced_fence === true &&
            (reissued.advanced_outbox !== true ||
              reissued.retired_receipt !== true ||
              reissued.reissued !== true)
          )
            throw new Error('ALLOCATE delayed resubmission reissue was incomplete.');
          if (reissued?.reissued !== true) return null;
        }
        const current = await findReceipt(manager, schema, input.generationId, 'ALLOCATE');
        if (current === null || current.operation_key !== key)
          throw new Error('ALLOCATE resume lost its receipt.');
        return { receipt: receiptFromRow(current), sourcePersisted: false };
      }
      const [expired] = await manager.query<
        {
          readonly reissued: boolean;
          readonly advanced_fence: boolean;
          readonly advanced_outbox: boolean;
          readonly retired_receipt: boolean;
        }[]
      >(
        `WITH advanced_fence AS (
           UPDATE ${schema}.media_stage_fences
           SET token=token+1,attempt=attempt+1,expires_at=clock_timestamp()+interval '30 seconds'
           WHERE generation_id=$1 AND stage='ALLOCATE' AND state='ACTIVE'
             AND token=$2 AND attempt=$3 AND expires_at <= clock_timestamp() AND attempt < 3
             AND EXISTS (
               SELECT 1 FROM ${schema}.media_file_effect_outbox outbox
               JOIN ${schema}.media_file_effect_work_receipts receipt ON receipt.outbox_id=outbox.id
                 AND receipt.fence_token=outbox.fence_token AND receipt.attempt=outbox.attempt
               WHERE outbox.id=$4 AND outbox.status='LEASED' AND outbox.fence_token=$2
                 AND outbox.attempt=$3 AND outbox.leased_until <= clock_timestamp()
                 AND receipt.id=$5 AND receipt.status='LEASED'
             )
           RETURNING token,attempt
         ), advanced_outbox AS (
           UPDATE ${schema}.media_file_effect_outbox
           SET fence_token=fence_token+1,attempt=attempt+1,leased_until=clock_timestamp()+interval '30 seconds'
           WHERE id=$4 AND status='LEASED' AND fence_token=$2 AND attempt=$3
             AND leased_until <= clock_timestamp()
             AND EXISTS (SELECT 1 FROM advanced_fence)
           RETURNING id,generation_id,session_id,stage,operation_key,fence_token,attempt
         ), retired_receipt AS (
           UPDATE ${schema}.media_file_effect_work_receipts
           SET status='RETRY',completed_at=clock_timestamp()
           WHERE id=$5 AND status='LEASED' AND EXISTS (SELECT 1 FROM advanced_outbox)
           RETURNING id
         ), new_receipt AS (
           INSERT INTO ${schema}.media_file_effect_work_receipts
             (id,outbox_id,generation_id,session_id,stage,operation_key,fence_token,attempt,status)
            SELECT $6,o.id,o.generation_id,o.session_id,o.stage,o.operation_key,o.fence_token,o.attempt,'LEASED'
            FROM advanced_outbox o
            WHERE EXISTS (SELECT 1 FROM retired_receipt)
           RETURNING id
          ) SELECT EXISTS (SELECT 1 FROM new_receipt) AS reissued,
                   EXISTS (SELECT 1 FROM advanced_fence) AS advanced_fence,
                   EXISTS (SELECT 1 FROM advanced_outbox) AS advanced_outbox,
                   EXISTS (SELECT 1 FROM retired_receipt) AS retired_receipt`,
        [
          input.generationId,
          existing.fence_token,
          existing.attempt,
          existing.outbox_id,
          existing.receipt_id,
          randomUUID(),
        ],
      );
      if (
        expired?.advanced_fence === true &&
        (expired.advanced_outbox !== true ||
          expired.retired_receipt !== true ||
          expired.reissued !== true)
      )
        throw new Error('ALLOCATE reissue transition was incomplete.');
      if (expired?.reissued !== true) return null;
      const current = await findReceipt(manager, schema, input.generationId, 'ALLOCATE');
      if (current === null || current.operation_key !== key) return null;
      return {
        receipt: receiptFromRow(current),
        sourcePersisted: false,
      };
    }
    const [currentFence] = await manager.query<{ token: string; attempt: number }[]>(
      `SELECT token,attempt FROM ${schema}.media_stage_fences
       WHERE generation_id=$1 AND stage='ALLOCATE' AND state='ACTIVE' AND expires_at > clock_timestamp()
       FOR UPDATE`,
      [input.generationId],
    );
    if (currentFence === undefined) return null;
    const operationId = randomUUID();
    const outboxId = randomUUID();
    const receiptId = randomUUID();
    await manager.query(
      `INSERT INTO ${schema}.media_file_effect_operations
       (id,generation_id,session_id,intent_id,stage,operation_key,source_identity,adapter_identity,expected_sha256,expected_byte_length,state)
       VALUES ($1,$2,$3,$4,'ALLOCATE',$5,$6,$7,$8,$9,'PENDING')`,
      [
        operationId,
        input.generationId,
        input.sessionId,
        input.initialIntentId,
        key,
        sourceIdentity,
        ADAPTER_IDENTITY,
        expected.expected_sha256,
        expected.expected_byte_length,
      ],
    );
    await manager.query(
      `INSERT INTO ${schema}.media_file_effect_outbox
       (id,operation_id,generation_id,session_id,stage,operation_key,status,attempt,fence_token,leased_until)
       VALUES ($1,$2,$3,$4,'ALLOCATE',$5,'LEASED',$6,$7,clock_timestamp()+interval '30 seconds')`,
      [
        outboxId,
        operationId,
        input.generationId,
        input.sessionId,
        key,
        currentFence.attempt,
        currentFence.token,
      ],
    );
    await manager.query(
      `INSERT INTO ${schema}.media_file_effect_work_receipts
       (id,outbox_id,generation_id,session_id,stage,operation_key,fence_token,attempt,status)
       VALUES ($1,$2,$3,$4,'ALLOCATE',$5,$6,$7,'LEASED')`,
      [
        receiptId,
        outboxId,
        input.generationId,
        input.sessionId,
        key,
        currentFence.token,
        currentFence.attempt,
      ],
    );
    return {
      receipt: {
        outboxId,
        receiptId,
        generationId: input.generationId,
        sessionId: input.sessionId,
        stage: 'ALLOCATE',
        operationKey: key,
        fenceToken: Number(currentFence.token),
        attempt: currentFence.attempt,
      },
      sourcePersisted: false,
    };
  }

  private async consumeInTransaction(
    manager: EntityManager,
    receipt: MediaFileEffectsDispatchReceipt,
  ): Promise<
    | MediaFileEffectsConsumeResult
    | { readonly kind: 'FINALIZE_COMMITTED'; readonly finalizeReceiptId: string }
  > {
    const schema = mediaPostgresSchema(manager);
    const current = await lockReceipt(manager, schema, receipt);
    if (current === null) {
      const replay = await findPostRecorderProof(manager, schema, receipt);
      if (
        replay !== null &&
        replay.finalize_receipt_id !== undefined &&
        replay.finalize_receipt_id !== null
      )
        return { kind: 'FINALIZE_COMMITTED', finalizeReceiptId: replay.finalize_receipt_id };
      const completed = await findCompletedReceipt(manager, schema, receipt);
      return completed ? { kind: 'COMPLETED', receipt } : { kind: 'STALE_OR_CONFLICT' };
    }
    if (current.status === 'COMPLETED') return { kind: 'COMPLETED', receipt };
    if (current.status === 'PROOF_READY') {
      if (
        receipt.stage !== 'FINALIZE' ||
        current.finalize_receipt_id === undefined ||
        current.finalize_receipt_id === null
      )
        return { kind: 'STALE_OR_CONFLICT' };
      // A lost recorder acknowledgement replays the one committed FINALIZE fact, never a new fact.
      return { kind: 'FINALIZE_COMMITTED', finalizeReceiptId: current.finalize_receipt_id };
    }
    if (receipt.stage === 'ALLOCATE') {
      const [source] = await manager.query<{ exact: boolean }[]>(
        `SELECT EXISTS (
           SELECT 1 FROM ${schema}.media_file_effect_operations operation
           JOIN ${schema}.media_file_effect_sources source
             ON source.generation_id=operation.generation_id
           WHERE operation.generation_id=$1 AND operation.stage='ALLOCATE'
             AND operation.operation_key=$2 AND source.session_id=operation.session_id
             AND source.source_identity=operation.source_identity
             AND source.adapter_identity=operation.adapter_identity
             AND source.sha256=operation.expected_sha256
             AND source.byte_length=operation.expected_byte_length
             AND octet_length(source.bytes)=source.byte_length
         ) AS exact`,
        [receipt.generationId, receipt.operationKey],
      );
      // A committed admission without durable source bytes is never allowed to dispatch WRITE.
      if (source?.exact !== true) return { kind: 'STALE_OR_CONFLICT' };
    }
    if (receipt.stage === 'WRITE') {
      const [source] = await manager.query<
        Pick<SourceRow, 'source_identity' | 'sha256' | 'byte_length'>[]
      >(
        `SELECT source_identity, sha256, byte_length FROM ${schema}.media_file_effect_sources
         WHERE generation_id = $1 FOR UPDATE`,
        [receipt.generationId],
      );
      if (source === undefined) {
        return (await terminalizeCurrent(manager, schema, receipt, 'SOURCE_UNAVAILABLE'))
          ? { kind: 'TERMINAL', receipt }
          : { kind: 'STALE_OR_CONFLICT' };
      }
      const written = await manager.query<{ generation_id: string }[]>(
        `INSERT INTO ${schema}.media_file_effect_bytes
           (generation_id,operation_key,fence_token,sha256,byte_length,bytes)
         SELECT $1,$2,$3,s.sha256,s.byte_length,s.bytes
         FROM ${schema}.media_file_effect_sources s
         WHERE EXISTS (SELECT 1 FROM ${schema}.media_stage_fences WHERE generation_id=$1 AND stage='WRITE'
                       AND token=$3 AND state='ACTIVE')
           AND s.generation_id=$1 AND octet_length(s.bytes)=s.byte_length
         ON CONFLICT (generation_id) DO NOTHING
         RETURNING generation_id`,
        [receipt.generationId, receipt.operationKey, receipt.fenceToken],
      );
      if (written.length === 0) {
        return (await terminalizeCurrent(manager, schema, receipt, 'MISMATCH'))
          ? { kind: 'TERMINAL', receipt }
          : { kind: 'STALE_OR_CONFLICT' };
      }
    }
    if (receipt.stage === 'FINALIZE') {
      const [exact] = await manager.query<{ exact: boolean }[]>(
        `SELECT EXISTS (
           SELECT 1 FROM ${schema}.media_file_effect_sources s
           JOIN ${schema}.media_file_effect_bytes b ON b.generation_id=s.generation_id
           JOIN ${schema}.media_file_effect_operations operation
             ON operation.generation_id=s.generation_id
              AND operation.stage='FINALIZE' AND operation.operation_key=$2
           WHERE s.generation_id=$1 AND s.sha256=operation.expected_sha256
             AND s.byte_length=operation.expected_byte_length
             AND b.operation_key=operation.predecessor_operation_key
             AND b.sha256=s.sha256 AND b.byte_length=s.byte_length
             AND octet_length(s.bytes)=s.byte_length AND octet_length(b.bytes)=b.byte_length
             AND encode(sha256(s.bytes),'hex')=s.sha256
             AND encode(sha256(b.bytes),'hex')=b.sha256 AND s.bytes=b.bytes
         ) AS exact`,
        [receipt.generationId, receipt.operationKey],
      );
      if (exact?.exact !== true) {
        return (await terminalizeCurrent(manager, schema, receipt, 'MISMATCH'))
          ? { kind: 'TERMINAL', receipt }
          : { kind: 'STALE_OR_CONFLICT' };
      }
      const finalizeReceiptId = randomUUID();
      // Leave the MDI-001 FINALIZE intent/fence PENDING/ACTIVE. FileReadyRecorder consumes them.
      await manager.query(
        `UPDATE ${schema}.media_upload_sessions SET state='VERIFIED', verified_source_identity=$2,
           verified_adapter_version=$3, verified_sha256=expected_sha256, verified_byte_length=expected_byte_length
         WHERE generation_id=$1 AND state='OPEN'`,
        [receipt.generationId, `postgres-source/${receipt.generationId}`, ADAPTER_IDENTITY],
      );
      await manager.query(
        `INSERT INTO ${schema}.media_finalize_receipts
         (id,generation_id,session_id,intent_id,stage,fence_token,source_identity,object_identity,sha256,byte_length,expected_content_version,verifier,status)
         SELECT $1,i.generation_id,i.session_id,i.id,'FINALIZE',$2,s.verified_source_identity,i.final_object_identity,
           i.expected_sha256,i.expected_byte_length,i.expected_content_version,'MEDIA_FINALIZER','VERIFIED'
         FROM ${schema}.media_effect_intents i JOIN ${schema}.media_upload_sessions s ON s.id=i.session_id
         WHERE i.generation_id=$3 AND i.stage='FINALIZE'`,
        [finalizeReceiptId, receipt.fenceToken, receipt.generationId],
      );
      await manager.query(
        `UPDATE ${schema}.media_file_effect_work_receipts
         SET status = 'PROOF_READY', finalize_receipt_id = $2
         WHERE id = $1 AND status = 'LEASED'`,
        [receipt.receiptId, finalizeReceiptId],
      );
      return { kind: 'FINALIZE_COMMITTED', finalizeReceiptId };
    }
    await completeCurrent(manager, schema, receipt);
    await this.createNext(manager, schema, receipt);
    return { kind: 'COMPLETED', receipt };
  }

  private async createNext(
    manager: EntityManager,
    schema: string,
    receipt: MediaFileEffectsDispatchReceipt,
  ): Promise<void> {
    const next: MediaFileEffectStage = receipt.stage === 'ALLOCATE' ? 'WRITE' : 'FINALIZE';
    const [source] = await manager.query<SourceRow[]>(
      `SELECT source_identity,sha256,byte_length,bytes FROM ${schema}.media_file_effect_sources WHERE generation_id=$1`,
      [receipt.generationId],
    );
    if (source === undefined) throw new Error('Verified source disappeared.');
    const intentId = randomUUID();
    const operationId = randomUUID();
    const outboxId = randomUUID();
    const receiptId = randomUUID();
    await manager.query(
      `INSERT INTO ${schema}.media_effect_intents
      (id,generation_id,session_id,stage,staging_identity,final_object_identity,expected_sha256,expected_byte_length,expected_content_version,correlation_id,payload_version,state)
      SELECT $1,generation_id,session_id,$2,staging_identity,final_object_identity,expected_sha256,expected_byte_length,expected_content_version,$3,1,'PENDING'
      FROM ${schema}.media_effect_intents WHERE generation_id=$4 AND stage='ALLOCATE'`,
      [intentId, next, randomUUID(), receipt.generationId],
    );
    const [nextIdentity] = await manager.query<SourceExpectationRow[]>(
      `SELECT i.id AS intent_id,i.staging_identity,i.final_object_identity,i.expected_sha256,i.expected_byte_length,
              i.expected_content_version,i.correlation_id,i.payload_version,c.content_kind
       FROM ${schema}.media_effect_intents i
       JOIN ${schema}.media_immutable_content c ON c.id=i.generation_id
       WHERE i.id=$1 AND i.generation_id=$2 AND i.session_id=$3 AND i.stage=$4`,
      [intentId, receipt.generationId, receipt.sessionId, next],
    );
    if (nextIdentity === undefined) throw new Error('Immutable downstream intent disappeared.');
    const key = operationKey(
      receipt.generationId,
      receipt.sessionId,
      next,
      source.source_identity,
      nextIdentity,
    );
    await manager.query(
      `INSERT INTO ${schema}.media_stage_fences (generation_id,stage,intent_id,token,attempt,expires_at,state)
      VALUES ($1,$2,$3,1,1,clock_timestamp()+interval '30 seconds','ACTIVE')`,
      [receipt.generationId, next, intentId],
    );
    await manager.query(
      `INSERT INTO ${schema}.media_file_effect_operations
      (id,generation_id,session_id,intent_id,stage,operation_key,source_identity,adapter_identity,expected_sha256,expected_byte_length,predecessor_receipt_id,predecessor_operation_key,state)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'PENDING')`,
      [
        operationId,
        receipt.generationId,
        receipt.sessionId,
        intentId,
        next,
        key,
        source.source_identity,
        ADAPTER_IDENTITY,
        source.sha256,
        source.byte_length,
        receipt.receiptId,
        receipt.operationKey,
      ],
    );
    await manager.query(
      `INSERT INTO ${schema}.media_file_effect_outbox (id,operation_id,generation_id,session_id,stage,operation_key,status,attempt,fence_token,leased_until)
      VALUES ($1,$2,$3,$4,$5,$6,'PENDING',1,1,NULL)`,
      [outboxId, operationId, receipt.generationId, receipt.sessionId, next, key],
    );
    await manager.query(
      `INSERT INTO ${schema}.media_file_effect_work_receipts (id,outbox_id,generation_id,session_id,stage,operation_key,fence_token,attempt,status)
      VALUES ($1,$2,$3,$4,$5,$6,1,1,'PENDING')`,
      [receiptId, outboxId, receipt.generationId, receipt.sessionId, next, key],
    );
  }

  private async scheduleRetry(
    receipt: MediaFileEffectsDispatchReceipt,
  ): Promise<MediaFileEffectsConsumeResult> {
    try {
      const scheduled = await this.dataSource.transaction(async (manager) => {
        const schema = mediaPostgresSchema(manager);
        const current = await lockReceipt(manager, schema, receipt);
        if (current === null) return null;
        if (receipt.attempt >= 3) {
          return (await terminalizeCurrent(manager, schema, receipt, 'RETRY_EXHAUSTED'))
            ? { terminal: true as const }
            : null;
        }
        const retryDelay = RETRY_DELAYS_MS[receipt.attempt - 1];
        if (retryDelay === undefined) {
          return (await terminalizeCurrent(manager, schema, receipt, 'RETRY_EXHAUSTED'))
            ? { terminal: true as const }
            : null;
        }
        const retryAt = new Date(this.now().getTime() + retryDelay);
        const advancedFence = await manager.query<{ token: string; attempt: number }[]>(
          `WITH updated AS (
             UPDATE ${schema}.media_stage_fences
             SET token=token+1,attempt=attempt+1,expires_at=clock_timestamp()+interval '30 seconds'
             WHERE generation_id=$1 AND stage=$2 AND token=$3 AND state='ACTIVE'
             RETURNING token,attempt
           ) SELECT token,attempt FROM updated`,
          [receipt.generationId, receipt.stage, receipt.fenceToken],
        );
        if (advancedFence.length !== 1) return null;
        const [next] = await manager.query<{ fence_token: string; attempt: number }[]>(
          `WITH updated AS (
             UPDATE ${schema}.media_file_effect_outbox
             SET status='PENDING',attempt=attempt+1,fence_token=fence_token+1,retry_at=$2,leased_until=NULL WHERE id=$1
             RETURNING fence_token,attempt
           ) SELECT fence_token,attempt FROM updated`,
          [receipt.outboxId, retryAt],
        );
        if (next === undefined) return null;
        await manager.query(
          `UPDATE ${schema}.media_file_effect_work_receipts SET status='RETRY',completed_at=clock_timestamp() WHERE id=$1`,
          [receipt.receiptId],
        );
        const receiptId = randomUUID();
        await manager.query(
          `INSERT INTO ${schema}.media_file_effect_work_receipts
             (id,outbox_id,generation_id,session_id,stage,operation_key,fence_token,attempt,status)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PENDING')`,
          [
            receiptId,
            receipt.outboxId,
            receipt.generationId,
            receipt.sessionId,
            receipt.stage,
            receipt.operationKey,
            next.fence_token,
            next.attempt,
          ],
        );
        return {
          terminal: false as const,
          receipt: {
            ...receipt,
            receiptId,
            fenceToken: Number(next.fence_token),
            attempt: next.attempt,
          },
          retryAt,
        };
      });
      if (scheduled === null) return { kind: 'STALE_OR_CONFLICT' };
      return scheduled.terminal
        ? { kind: 'TERMINAL', receipt }
        : { kind: 'RETRY_SCHEDULED', receipt: scheduled.receipt, retryAt: scheduled.retryAt };
    } catch {
      return { kind: 'UNAVAILABLE' };
    }
  }

  private async recoverInTransaction(
    manager: EntityManager,
    input: MediaFileEffectRecoveryRequest,
  ): Promise<Nullable<MediaFileEffectsDispatchReceipt>> {
    const schema = mediaPostgresSchema(manager);
    const stage = input.stage;
    const rows = await manager.query<ReceiptRow[]>(
      `SELECT o.id outbox_id,r.id receipt_id,o.generation_id,o.session_id,o.stage,o.operation_key,o.fence_token,o.attempt,
              o.status AS outbox_status,r.status AS receipt_status,r.finalize_receipt_id,
              o.leased_until > clock_timestamp() AS outbox_authority_active,
              f.expires_at > clock_timestamp() AS fence_authority_active
      FROM ${schema}.media_file_effect_outbox o
      JOIN ${schema}.media_file_effect_work_receipts r
        ON r.outbox_id=o.id AND r.fence_token=o.fence_token AND r.attempt=o.attempt
      JOIN ${schema}.media_stage_fences f
        ON f.generation_id=o.generation_id AND f.stage=o.stage AND f.token=o.fence_token AND f.state='ACTIVE'
      WHERE o.generation_id=$1 AND o.status IN ('PENDING','LEASED') ${stage === undefined ? '' : 'AND o.stage=$2'}
      ORDER BY CASE o.stage WHEN 'ALLOCATE' THEN 1 WHEN 'WRITE' THEN 2 ELSE 3 END LIMIT 1 FOR UPDATE`,
      stage === undefined ? [input.generationId] : [input.generationId, stage],
    );
    const row = rows[0];
    if (row === undefined) return null;
    // A raw ALLOCATE has no durable replay input until its exact verified source commits. Recovery
    // must leave both a delayed retry and an interrupted ingress available for resubmission.
    if (row.stage === 'ALLOCATE' && !(await hasExactAllocatedSource(manager, schema, row)))
      return null;
    if (
      row.receipt_status === 'PROOF_READY' &&
      row.stage === 'FINALIZE' &&
      row.finalize_receipt_id !== undefined &&
      row.finalize_receipt_id !== null &&
      row.outbox_authority_active === true &&
      row.fence_authority_active === true
    ) {
      return receiptFromRow(row);
    }
    if (row.outbox_status === 'PENDING') {
      if (row.receipt_status !== 'PENDING') return null;
      if (row.fence_authority_active !== true) {
        const receiptId = randomUUID();
        const reissued = await manager.query<
          {
            readonly fence_token: Optional<string>;
            readonly attempt: Optional<number>;
            readonly receipt_id: Optional<string>;
            readonly reissued: boolean;
            readonly advanced_fence: boolean;
            readonly advanced_outbox: boolean;
            readonly retired_receipt: boolean;
          }[]
        >(
          `WITH advanced_fence AS (
             UPDATE ${schema}.media_stage_fences fence
             SET token=token+1,expires_at=clock_timestamp()+interval '30 seconds'
             WHERE fence.generation_id=$1 AND fence.stage=$2 AND fence.token=$3
               AND fence.state='ACTIVE' AND fence.expires_at <= clock_timestamp()
               AND EXISTS (
                 SELECT 1 FROM ${schema}.media_file_effect_outbox outbox
                  JOIN ${schema}.media_file_effect_work_receipts receipt ON receipt.outbox_id=outbox.id
                    AND receipt.fence_token=outbox.fence_token AND receipt.attempt=outbox.attempt
                  WHERE outbox.id=$4 AND outbox.status='PENDING' AND outbox.fence_token=$3
                    AND outbox.attempt=$7 AND receipt.id=$6 AND receipt.status='PENDING'
                   AND (outbox.retry_at IS NULL OR outbox.retry_at <= $5)
               )
             RETURNING token,attempt
           ), advanced_outbox AS (
             UPDATE ${schema}.media_file_effect_outbox outbox
             SET status='LEASED',fence_token=fence.token,leased_until=clock_timestamp()+interval '30 seconds'
             FROM advanced_fence fence
             WHERE outbox.id=$4 AND outbox.status='PENDING' AND outbox.fence_token=$3
                AND outbox.attempt=$7
               AND (outbox.retry_at IS NULL OR outbox.retry_at <= $5)
              RETURNING outbox.id,outbox.generation_id,outbox.session_id,outbox.stage,
                        outbox.operation_key,outbox.fence_token,outbox.attempt
           ), retired_receipt AS (
             UPDATE ${schema}.media_file_effect_work_receipts receipt
             SET status='RETRY',completed_at=clock_timestamp()
             WHERE receipt.id=$6 AND receipt.outbox_id=$4 AND receipt.fence_token=$3
               AND receipt.attempt=$7 AND receipt.status='PENDING'
               AND EXISTS (SELECT 1 FROM advanced_outbox)
             RETURNING receipt.id
           ), new_receipt AS (
             INSERT INTO ${schema}.media_file_effect_work_receipts
               (id,outbox_id,generation_id,session_id,stage,operation_key,fence_token,attempt,status)
              SELECT $8,outbox.id,outbox.generation_id,outbox.session_id,outbox.stage,
                     outbox.operation_key,outbox.fence_token,outbox.attempt,'LEASED'
              FROM advanced_outbox outbox
              WHERE EXISTS (SELECT 1 FROM retired_receipt)
             RETURNING id,fence_token,attempt
            ) SELECT (SELECT fence_token FROM new_receipt) AS fence_token,
                     (SELECT attempt FROM new_receipt) AS attempt,
                     (SELECT id FROM new_receipt) AS receipt_id,
                     EXISTS (SELECT 1 FROM new_receipt) AS reissued,
                     EXISTS (SELECT 1 FROM advanced_fence) AS advanced_fence,
                     EXISTS (SELECT 1 FROM advanced_outbox) AS advanced_outbox,
                     EXISTS (SELECT 1 FROM retired_receipt) AS retired_receipt`,
          [
            row.generation_id,
            row.stage,
            row.fence_token,
            row.outbox_id,
            this.now(),
            row.receipt_id,
            row.attempt,
            receiptId,
          ],
        );
        const current = reissued[0];
        if (
          current?.advanced_fence === true &&
          (current.advanced_outbox !== true ||
            current.retired_receipt !== true ||
            current.reissued !== true)
        )
          throw new Error('Pending recovery reissue transition was incomplete.');
        return current === undefined ||
          current.reissued !== true ||
          current.fence_token === undefined ||
          current.attempt === undefined ||
          current.receipt_id === undefined
          ? null
          : {
              ...receiptFromRow(row),
              receiptId: current.receipt_id,
              fenceToken: Number(current.fence_token),
              attempt: current.attempt,
            };
      }
      const [eligible] = await manager.query<
        { readonly outbox_resumed: boolean; readonly receipt_resumed: boolean }[]
      >(
        `WITH resumed_outbox AS (
           UPDATE ${schema}.media_file_effect_outbox
           SET status='LEASED',leased_until=clock_timestamp()+interval '30 seconds'
           WHERE id=$1 AND status='PENDING' AND fence_token=$2 AND attempt=$3
             AND (retry_at IS NULL OR retry_at <= $4)
           RETURNING id
         ), resumed_receipt AS (
           UPDATE ${schema}.media_file_effect_work_receipts
           SET status='LEASED'
           WHERE id=$5 AND outbox_id=$1 AND fence_token=$2 AND attempt=$3 AND status='PENDING'
             AND EXISTS (SELECT 1 FROM resumed_outbox)
           RETURNING id
         ) SELECT EXISTS (SELECT 1 FROM resumed_outbox) AS outbox_resumed,
                  EXISTS (SELECT 1 FROM resumed_receipt) AS receipt_resumed`,
        [row.outbox_id, row.fence_token, row.attempt, this.now(), row.receipt_id],
      );
      if (eligible?.outbox_resumed === true && eligible.receipt_resumed !== true)
        throw new Error('Pending recovery activation was incomplete.');
      return eligible?.receipt_resumed === true ? receiptFromRow(row) : null;
    }
    const reissued = await manager.query<{ token: string; attempt: number }[]>(
      `WITH updated AS (
         UPDATE ${schema}.media_stage_fences fence
         SET token=token+1,expires_at=clock_timestamp()+interval '30 seconds'
         WHERE fence.generation_id=$1 AND fence.stage=$2 AND fence.token=$3
           AND fence.state='ACTIVE' AND fence.expires_at <= clock_timestamp()
           AND EXISTS (
             SELECT 1 FROM ${schema}.media_file_effect_outbox outbox
             WHERE outbox.id=$4 AND outbox.status='LEASED' AND outbox.fence_token=$3
               AND outbox.attempt=$5 AND outbox.leased_until <= clock_timestamp()
           )
         RETURNING token,attempt
       ) SELECT token,attempt FROM updated`,
      [row.generation_id, row.stage, row.fence_token, row.outbox_id, row.attempt],
    );
    const nextFence = reissued[0];
    if (nextFence === undefined) return null;
    const reissuedOutbox = await manager.query<{ fence_token: string; attempt: number }[]>(
      `WITH updated AS (
         UPDATE ${schema}.media_file_effect_outbox
         SET fence_token=$2,leased_until=clock_timestamp()+interval '30 seconds'
         WHERE id=$1 AND status='LEASED' AND leased_until <= clock_timestamp() AND fence_token=$3
           AND attempt=$4
         RETURNING fence_token,attempt
       ) SELECT fence_token,attempt FROM updated`,
      [row.outbox_id, nextFence.token, row.fence_token, row.attempt],
    );
    const next = reissuedOutbox[0];
    if (next === undefined) return null;
    await manager.query(
      `UPDATE ${schema}.media_file_effect_work_receipts
       SET status='RETRY',completed_at=clock_timestamp()
       WHERE id=$1 AND outbox_id=$2 AND fence_token=$3 AND attempt=$4
         AND status IN ('LEASED','PROOF_READY')`,
      [row.receipt_id, row.outbox_id, row.fence_token, row.attempt],
    );
    const receiptId = randomUUID();
    await manager.query(
      `INSERT INTO ${schema}.media_file_effect_work_receipts
         (id,outbox_id,generation_id,session_id,stage,operation_key,fence_token,attempt,status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'LEASED')`,
      [
        receiptId,
        row.outbox_id,
        row.generation_id,
        row.session_id,
        row.stage,
        row.operation_key,
        next.fence_token,
        next.attempt,
      ],
    );
    return {
      ...receiptFromRow(row),
      receiptId,
      fenceToken: Number(next.fence_token),
      attempt: next.attempt,
    };
  }
}

type RecoveryProbeOutcome =
  'EXACT' | 'MISMATCH' | 'SOURCE_UNAVAILABLE' | 'TARGET_ABSENT' | 'UNCERTAINTY';

/** Persists the recovered worker authority before observing source or target bytes. */
async function beginRecoveryProbe(
  manager: EntityManager,
  schema: string,
  receipt: ReceiptRow,
): Promise<string> {
  const probeId = randomUUID();
  await manager.query(
    `INSERT INTO ${schema}.media_file_effect_recovery_probes
       (id,outbox_id,receipt_id,generation_id,stage,operation_key,fence_token,attempt,outcome)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PENDING')`,
    [
      probeId,
      receipt.outbox_id,
      receipt.receipt_id,
      receipt.generation_id,
      receipt.stage,
      receipt.operation_key,
      receipt.fence_token,
      receipt.attempt,
    ],
  );
  return probeId;
}

async function observeRecoveryProbe(
  manager: EntityManager,
  schema: string,
  receipt: ReceiptRow,
  probeId: string,
): Promise<RecoveryProbeOutcome> {
  const [observed] = await manager.query<{ outcome: RecoveryProbeOutcome }[]>(
    `SELECT CASE
       WHEN source.generation_id IS NULL THEN 'SOURCE_UNAVAILABLE'
       WHEN source.sha256 <> operation.expected_sha256
         OR source.byte_length <> operation.expected_byte_length
         OR octet_length(source.bytes) <> source.byte_length
         OR encode(sha256(source.bytes),'hex') <> source.sha256 THEN 'MISMATCH'
       WHEN $2 = 'ALLOCATE' THEN 'EXACT'
       WHEN target.generation_id IS NULL THEN 'TARGET_ABSENT'
       WHEN target.operation_key <> CASE WHEN $2 = 'FINALIZE' THEN operation.predecessor_operation_key ELSE operation.operation_key END
         OR target.sha256 <> source.sha256
         OR target.byte_length <> source.byte_length
         OR octet_length(target.bytes) <> target.byte_length
         OR encode(sha256(target.bytes),'hex') <> target.sha256
         OR target.bytes <> source.bytes THEN 'MISMATCH'
       ELSE 'EXACT'
     END AS outcome
     FROM ${schema}.media_file_effect_operations operation
     LEFT JOIN ${schema}.media_file_effect_sources source ON source.generation_id=operation.generation_id
     LEFT JOIN ${schema}.media_file_effect_bytes target ON target.generation_id=operation.generation_id
     WHERE operation.generation_id=$1 AND operation.stage=$2 AND operation.operation_key=$3
     FOR UPDATE OF operation`,
    [receipt.generation_id, receipt.stage, receipt.operation_key],
  );
  const outcome = observed?.outcome ?? 'UNCERTAINTY';
  await manager.query(
    `UPDATE ${schema}.media_file_effect_recovery_probes
     SET outcome=$2,observed_at=clock_timestamp() WHERE id=$1 AND outcome='PENDING'`,
    [probeId, outcome],
  );
  const updated = await manager.query<{ id: string }[]>(
    `SELECT id FROM ${schema}.media_file_effect_recovery_probes
     WHERE id=$1 AND outcome=$2 AND observed_at IS NOT NULL`,
    [probeId, outcome],
  );
  if (updated.length !== 1) throw new Error('Recovery probe observation was not recorded.');
  return outcome;
}

async function isPendingRecoveryProbe(
  manager: EntityManager,
  schema: string,
  probeId: string,
  receipt: ReceiptRow,
): Promise<boolean> {
  const rows = await manager.query<{ id: string }[]>(
    `SELECT id FROM ${schema}.media_file_effect_recovery_probes
     WHERE id=$1 AND outbox_id=$2 AND receipt_id=$3 AND generation_id=$4
       AND fence_token=$5 AND attempt=$6 AND outcome='PENDING' FOR UPDATE`,
    [
      probeId,
      receipt.outbox_id,
      receipt.receipt_id,
      receipt.generation_id,
      receipt.fence_token,
      receipt.attempt,
    ],
  );
  return rows.length === 1;
}

async function lockBase(
  manager: EntityManager,
  schema: string,
  generationId: string,
  sessionId: string,
  stage: MediaFileEffectStage,
): Promise<void> {
  await manager.query(
    `SELECT id FROM ${schema}.media_upload_sessions WHERE generation_id=$1 AND id=$2 FOR UPDATE`,
    [generationId, sessionId],
  );
  await manager.query(
    `SELECT id FROM ${schema}.media_effect_intents WHERE generation_id=$1 AND stage=$2 FOR UPDATE`,
    [generationId, stage],
  );
  await manager.query(
    `SELECT generation_id FROM ${schema}.media_stage_fences WHERE generation_id=$1 AND stage=$2 FOR UPDATE`,
    [generationId, stage],
  );
}

async function lockReceipt(
  manager: EntityManager,
  schema: string,
  receipt: MediaFileEffectsDispatchReceipt,
): Promise<Nullable<ReceiptRow>> {
  await lockBase(manager, schema, receipt.generationId, receipt.sessionId, receipt.stage);
  const [row] = await manager.query<ReceiptRow[]>(
    `SELECT o.id outbox_id,r.id receipt_id,o.generation_id,o.session_id,o.stage,o.operation_key,o.fence_token,o.attempt,r.status,r.finalize_receipt_id
    FROM ${schema}.media_file_effect_outbox o
    JOIN ${schema}.media_file_effect_work_receipts r
      ON r.outbox_id=o.id AND r.fence_token=o.fence_token AND r.attempt=o.attempt
    JOIN ${schema}.media_file_effect_operations operation
      ON operation.id=o.operation_id AND operation.generation_id=o.generation_id AND operation.session_id=o.session_id
        AND operation.stage=o.stage AND operation.operation_key=o.operation_key
    JOIN ${schema}.media_stage_fences f ON f.generation_id=o.generation_id AND f.stage=o.stage
    WHERE o.id=$1 AND r.id=$2 AND o.generation_id=$3 AND o.session_id=$4 AND o.stage=$5 AND o.operation_key=$6 AND o.fence_token=$7 AND o.attempt=$8
      AND r.status IN ('LEASED','PROOF_READY')
      AND o.status='LEASED' AND o.leased_until > clock_timestamp()
      AND f.token=o.fence_token AND f.state='ACTIVE' AND f.expires_at > clock_timestamp()
      AND (o.stage='ALLOCATE' OR EXISTS (
        SELECT 1 FROM ${schema}.media_file_effect_work_receipts predecessor
        JOIN ${schema}.media_file_effect_outbox predecessor_outbox ON predecessor_outbox.id=predecessor.outbox_id
        WHERE predecessor.id=operation.predecessor_receipt_id
          AND predecessor.generation_id=o.generation_id AND predecessor.session_id=o.session_id
          AND predecessor.operation_key=operation.predecessor_operation_key
          AND predecessor.status='COMPLETED' AND predecessor_outbox.status='COMPLETED'
          AND predecessor_outbox.stage=CASE o.stage WHEN 'WRITE' THEN 'ALLOCATE' ELSE 'WRITE' END
      )) FOR UPDATE`,
    [
      receipt.outboxId,
      receipt.receiptId,
      receipt.generationId,
      receipt.sessionId,
      receipt.stage,
      receipt.operationKey,
      receipt.fenceToken,
      receipt.attempt,
    ],
  );
  return row ?? null;
}

async function findCompletedReceipt(
  manager: EntityManager,
  schema: string,
  receipt: MediaFileEffectsDispatchReceipt,
): Promise<boolean> {
  const rows = await manager.query<{ id: string }[]>(
    `SELECT r.id FROM ${schema}.media_file_effect_outbox o
    JOIN ${schema}.media_file_effect_work_receipts r
      ON r.outbox_id=o.id AND r.fence_token=o.fence_token AND r.attempt=o.attempt
     WHERE o.id=$1 AND r.id=$2 AND o.generation_id=$3 AND o.session_id=$4 AND o.stage=$5
       AND o.operation_key=$6 AND o.fence_token=$7 AND o.attempt=$8
       AND o.status='COMPLETED' AND r.status='COMPLETED'`,
    [
      receipt.outboxId,
      receipt.receiptId,
      receipt.generationId,
      receipt.sessionId,
      receipt.stage,
      receipt.operationKey,
      receipt.fenceToken,
      receipt.attempt,
    ],
  );
  return rows.length === 1;
}

async function findPostRecorderProof(
  manager: EntityManager,
  schema: string,
  receipt: MediaFileEffectsDispatchReceipt,
): Promise<Nullable<ReceiptRow>> {
  if (receipt.stage !== 'FINALIZE') return null;
  const [row] = await manager.query<ReceiptRow[]>(
    `SELECT o.id outbox_id,r.id receipt_id,o.generation_id,o.session_id,o.stage,o.operation_key,o.fence_token,o.attempt,r.status,r.finalize_receipt_id
     FROM ${schema}.media_file_effect_outbox o
    JOIN ${schema}.media_file_effect_work_receipts r
      ON r.outbox_id=o.id AND r.fence_token=o.fence_token AND r.attempt=o.attempt
     JOIN ${schema}.media_stage_fences f ON f.generation_id=o.generation_id AND f.stage=o.stage AND f.token=o.fence_token
     JOIN ${schema}.media_finalize_receipts fact ON fact.id=r.finalize_receipt_id AND fact.status='VERIFIED'
     WHERE o.id=$1 AND r.id=$2 AND o.generation_id=$3 AND o.session_id=$4 AND o.operation_key=$5
       AND o.fence_token=$6 AND o.attempt=$7 AND o.status='LEASED' AND r.status='PROOF_READY'
       AND f.state='COMPLETED' AND fact.consumed_at IS NOT NULL FOR UPDATE`,
    [
      receipt.outboxId,
      receipt.receiptId,
      receipt.generationId,
      receipt.sessionId,
      receipt.operationKey,
      receipt.fenceToken,
      receipt.attempt,
    ],
  );
  return row ?? null;
}

async function findPostRecorderRecovery(
  manager: EntityManager,
  schema: string,
  input: MediaFileEffectRecoveryRequest,
): Promise<Nullable<MediaFileEffectsDispatchReceipt>> {
  if (input.stage !== undefined && input.stage !== 'FINALIZE') return null;
  const [row] = await manager.query<ReceiptRow[]>(
    `SELECT o.id outbox_id,r.id receipt_id,o.generation_id,o.session_id,o.stage,o.operation_key,o.fence_token,o.attempt,r.status,r.finalize_receipt_id
     FROM ${schema}.media_file_effect_outbox o
    JOIN ${schema}.media_file_effect_work_receipts r
      ON r.outbox_id=o.id AND r.fence_token=o.fence_token AND r.attempt=o.attempt
     JOIN ${schema}.media_stage_fences f ON f.generation_id=o.generation_id AND f.stage=o.stage AND f.token=o.fence_token
     JOIN ${schema}.media_finalize_receipts fact ON fact.id=r.finalize_receipt_id AND fact.status='VERIFIED'
     WHERE o.generation_id=$1 AND o.stage='FINALIZE' AND o.status='LEASED' AND r.status='PROOF_READY'
       AND f.state='COMPLETED' AND fact.consumed_at IS NOT NULL LIMIT 1 FOR UPDATE`,
    [input.generationId],
  );
  return row === undefined ? null : receiptFromRow(row);
}

async function lockPostRecorderProof(
  manager: EntityManager,
  schema: string,
  receipt: MediaFileEffectsDispatchReceipt,
): Promise<Nullable<ReceiptRow>> {
  return findPostRecorderProof(manager, schema, receipt);
}
async function findReceipt(
  manager: EntityManager,
  schema: string,
  generationId: string,
  stage: MediaFileEffectStage,
): Promise<Nullable<ReceiptRow>> {
  const [row] = await manager.query<ReceiptRow[]>(
    `SELECT o.id outbox_id,r.id receipt_id,o.generation_id,o.session_id,o.stage,o.operation_key,o.fence_token,o.attempt,
            o.status AS outbox_status,r.status AS receipt_status
     FROM ${schema}.media_file_effect_outbox o
     JOIN ${schema}.media_file_effect_work_receipts r
       ON r.outbox_id=o.id AND r.fence_token=o.fence_token AND r.attempt=o.attempt
     WHERE o.generation_id=$1 AND o.stage=$2 FOR UPDATE`,
    [generationId, stage],
  );
  return row ?? null;
}

async function hasExactAllocatedSource(
  manager: EntityManager,
  schema: string,
  receipt: ReceiptRow,
): Promise<boolean> {
  const [source] = await manager.query<{ readonly exact: boolean }[]>(
    `SELECT EXISTS (
       SELECT 1 FROM ${schema}.media_file_effect_operations operation
       JOIN ${schema}.media_file_effect_sources source
         ON source.generation_id=operation.generation_id
       WHERE operation.generation_id=$1 AND operation.stage='ALLOCATE'
         AND operation.operation_key=$2 AND source.session_id=operation.session_id
         AND source.source_identity=operation.source_identity
         AND source.adapter_identity=operation.adapter_identity
         AND source.sha256=operation.expected_sha256
         AND source.byte_length=operation.expected_byte_length
         AND octet_length(source.bytes)=source.byte_length
         AND encode(sha256(source.bytes),'hex')=source.sha256
     ) AS exact`,
    [receipt.generation_id, receipt.operation_key],
  );
  return source?.exact === true;
}
async function completeCurrent(
  manager: EntityManager,
  schema: string,
  receipt: MediaFileEffectsDispatchReceipt,
): Promise<void> {
  await manager.query(
    `UPDATE ${schema}.media_file_effect_work_receipts SET status='COMPLETED',completed_at=clock_timestamp() WHERE id=$1`,
    [receipt.receiptId],
  );
  await manager.query(
    `UPDATE ${schema}.media_file_effect_outbox SET status='COMPLETED',completed_at=clock_timestamp() WHERE id=$1`,
    [receipt.outboxId],
  );
  await manager.query(
    `UPDATE ${schema}.media_file_effect_operations SET state='COMPLETED' WHERE generation_id=$1 AND stage=$2`,
    [receipt.generationId, receipt.stage],
  );
  await manager.query(
    `UPDATE ${schema}.media_effect_intents SET state='COMPLETED' WHERE generation_id=$1 AND stage=$2`,
    [receipt.generationId, receipt.stage],
  );
  await manager.query(
    `UPDATE ${schema}.media_stage_fences SET state='COMPLETED' WHERE generation_id=$1 AND stage=$2 AND token=$3`,
    [receipt.generationId, receipt.stage, receipt.fenceToken],
  );
}
async function terminalizeCurrent(
  manager: EntityManager,
  schema: string,
  receipt: MediaFileEffectsDispatchReceipt,
  reason: MediaFileEffectTerminalReason,
): Promise<boolean> {
  const transitioned = await manager.query<{ id: string }[]>(
    `WITH terminal_receipt AS (
       UPDATE ${schema}.media_file_effect_work_receipts
       SET status='TERMINAL',terminal_reason=$9,completed_at=clock_timestamp()
       WHERE id=$2 AND outbox_id=$1 AND generation_id=$3 AND session_id=$4 AND stage=$5
         AND operation_key=$6 AND fence_token=$7 AND attempt=$8
         AND (status='LEASED' OR (stage='FINALIZE' AND status='PROOF_READY'))
       RETURNING outbox_id
     ), terminal_outbox AS (
       UPDATE ${schema}.media_file_effect_outbox
       SET status='TERMINAL',terminal_reason=$9,completed_at=clock_timestamp()
       WHERE id=$1 AND generation_id=$3 AND session_id=$4 AND stage=$5 AND operation_key=$6
         AND fence_token=$7 AND attempt=$8 AND status='LEASED'
         AND EXISTS (SELECT 1 FROM terminal_receipt)
       RETURNING operation_id
     ), terminal_operation AS (
       UPDATE ${schema}.media_file_effect_operations operation
       SET state='TERMINAL'
       FROM terminal_outbox outbox
       WHERE operation.id=outbox.operation_id AND operation.generation_id=$3 AND operation.stage=$5
         AND operation.operation_key=$6 AND operation.state='PENDING'
       RETURNING operation.intent_id
     ), terminal_intent AS (
       UPDATE ${schema}.media_effect_intents intent
       SET state='FAILED'
       FROM terminal_operation operation
       WHERE intent.id=operation.intent_id AND intent.generation_id=$3 AND intent.session_id=$4
         AND intent.stage=$5 AND intent.state='PENDING'
       RETURNING intent.id
     ), terminal_fence AS (
       UPDATE ${schema}.media_stage_fences fence
       SET state='FAILED'
       WHERE fence.generation_id=$3 AND fence.stage=$5 AND fence.token=$7 AND fence.state='ACTIVE'
         AND EXISTS (SELECT 1 FROM terminal_intent)
       RETURNING fence.generation_id
     )
     SELECT generation_id AS id FROM terminal_fence`,
    [
      receipt.outboxId,
      receipt.receiptId,
      receipt.generationId,
      receipt.sessionId,
      receipt.stage,
      receipt.operationKey,
      receipt.fenceToken,
      receipt.attempt,
      reason,
    ],
  );
  return transitioned.length === 1;
}

function terminalReasonForProbe(
  outcome: RecoveryProbeOutcome,
): Nullable<MediaFileEffectTerminalReason> {
  switch (outcome) {
    case 'SOURCE_UNAVAILABLE':
      return 'SOURCE_UNAVAILABLE';
    case 'MISMATCH':
    case 'TARGET_ABSENT':
      return 'MISMATCH';
    case 'UNCERTAINTY':
      return 'UNCERTAINTY';
    case 'EXACT':
      return null;
  }
}
function receiptFromRow(row: ReceiptRow): MediaFileEffectsDispatchReceipt {
  return {
    outboxId: row.outbox_id,
    receiptId: row.receipt_id,
    generationId: row.generation_id,
    sessionId: row.session_id,
    stage: row.stage,
    operationKey: row.operation_key,
    fenceToken: Number(row.fence_token),
    attempt: row.attempt,
  };
}
function operationKey(
  generationId: string,
  sessionId: string,
  stage: MediaFileEffectStage,
  sourceIdentity: string,
  expected: SourceExpectationRow,
): string {
  return sha256(
    `${generationId}\u0000${sessionId}\u0000${stage}\u0000${expected.intent_id}\u0000${stage === 'ALLOCATE' ? expected.staging_identity : expected.final_object_identity}\u0000${sourceIdentity}\u0000${ADAPTER_IDENTITY}\u0000${expected.expected_sha256}\u0000${expected.expected_byte_length}\u0000${expected.expected_content_version}\u0000${expected.correlation_id}\u0000${expected.payload_version}`,
  );
}
function sha256(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}
async function readBounded(stream: Readable, length: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let used = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    used += bytes.length;
    if (used > length) throw new Error('Source length overflow.');
    chunks.push(bytes);
  }
  const result = Buffer.concat(chunks, used);
  if (result.length !== length) throw new Error('Source length mismatch.');
  return result;
}
async function findTerminalReceipt(
  manager: EntityManager,
  schema: string,
  input: MediaFileEffectRecoveryRequest,
): Promise<Nullable<MediaFileEffectsDispatchReceipt>> {
  const stagePredicate = input.stage === undefined ? '' : 'AND o.stage=$2';
  const rows = await manager.query<ReceiptRow[]>(
    `SELECT o.id outbox_id,r.id receipt_id,o.generation_id,o.session_id,o.stage,o.operation_key,o.fence_token,o.attempt,r.status
     FROM ${schema}.media_file_effect_outbox o
     JOIN ${schema}.media_file_effect_work_receipts r
       ON r.outbox_id=o.id AND r.fence_token=o.fence_token AND r.attempt=o.attempt
     WHERE o.generation_id=$1
       AND (
         (o.status='TERMINAL' AND r.status='TERMINAL')
         OR (
           o.stage='FINALIZE' AND o.status='COMPLETED' AND r.status='COMPLETED'
           AND NOT EXISTS (
             SELECT 1 FROM ${schema}.media_file_effect_outbox active
             WHERE active.generation_id=o.generation_id AND active.status IN ('PENDING','LEASED')
           )
         )
       ) ${stagePredicate}
     ORDER BY CASE o.stage WHEN 'ALLOCATE' THEN 1 WHEN 'WRITE' THEN 2 ELSE 3 END DESC LIMIT 1`,
    input.stage === undefined ? [input.generationId] : [input.generationId, input.stage],
  );
  const row = rows[0];
  return row === undefined ? null : receiptFromRow(row);
}

function isTransientEffectError(error: unknown): boolean {
  if (error instanceof MediaFileEffectsTransientError) return true;
  if (!(error instanceof QueryFailedError)) return false;
  const driverError: unknown = error.driverError;
  if (typeof driverError !== 'object' || driverError === null) return false;
  const code = (driverError as { readonly code?: unknown }).code;
  return code === '40001' || code === '40P01';
}

/** Private composition seam for tests and internal workers; it registers no Nest provider or route. */
export class TypeOrmMediaFileEffectsFactory {
  private readonly service: MediaFileEffectsService;

  public constructor(
    dataSource: DataSource,
    ingress: MediaSourceIngressPort,
    now: () => Date = () => new Date(),
  ) {
    this.service = new MediaFileEffectsService(
      new TypeOrmMediaFileEffectsRepository(dataSource, ingress, now),
      new TypeOrmMediaImmutableContentFactory(dataSource),
    );
  }

  public enqueueReservedFile(
    input: MediaFileEffectsEnqueueRequest,
  ): Promise<MediaFileEffectsEnqueueResult> {
    return this.service.enqueueReservedFile(input);
  }

  public consume(input: MediaFileEffectsDispatchReceipt): Promise<MediaFileEffectsConsumeResult> {
    return this.service.consume(input);
  }

  public recover(input: MediaFileEffectRecoveryRequest): Promise<MediaFileEffectRecoveryResult> {
    return this.service.recover(input);
  }
}
