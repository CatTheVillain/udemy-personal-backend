import type { Nullable } from '#shared/types/absence.types';
import type { EntityManager } from 'typeorm';

import type { MediaRecordFileReady } from '../../../application/contracts/media-immutable-content.contracts';
import type {
  MediaFinalizeFacts,
  MediaFinalizeRepository,
} from '../../../application/interfaces/media-immutable-content.persistence';
import {
  MediaImmutableContentPersistenceMapper,
  type MediaFinalizeFactsRow,
} from '../mappers/media-immutable-content.persistence-mapper';
import { mediaPostgresSchema } from '../media-postgres-schema';

interface MediaFinalizeCompletionRow {
  readonly session_completed: boolean;
  readonly intent_completed: boolean;
  readonly fence_completed: boolean;
}

export class TypeOrmMediaFinalizeRepository implements MediaFinalizeRepository {
  private readonly schema: string;

  public constructor(private readonly manager: EntityManager) {
    this.schema = mediaPostgresSchema(manager);
  }

  public async lockUploadSession(generationId: string): Promise<void> {
    await this.manager.query(
      `SELECT id FROM ${this.schema}.media_upload_sessions WHERE generation_id = $1 FOR UPDATE`,
      [generationId],
    );
  }

  public async lockEvidence(input: MediaRecordFileReady): Promise<Nullable<MediaFinalizeFacts>> {
    const { generationId, finalizeReceiptId } = input;
    // These are generation-owned rows only. Refusing an unrelated receipt must not lock its owner.
    await this.manager.query(
      `SELECT id FROM ${this.schema}.media_effect_intents
       WHERE generation_id = $1 AND stage = 'FINALIZE' FOR UPDATE`,
      [generationId],
    );
    await this.manager.query(
      `SELECT generation_id FROM ${this.schema}.media_stage_fences
       WHERE generation_id = $1 AND stage = 'FINALIZE' FOR UPDATE`,
      [generationId],
    );
    await this.manager.query(
      `SELECT id FROM ${this.schema}.media_finalize_receipts
       WHERE generation_id = $1 AND id = $2 FOR UPDATE`,
      [generationId, finalizeReceiptId],
    );

    // The timestamp-bearing predicates run after every lock wait.
    const [fact] = await this.manager.query<MediaFinalizeFactsRow[]>(
      `SELECT session_id, intent_id, verified, exact, current_fence, eligible
       FROM ${this.schema}.media_file_finalize_facts WHERE generation_id = $1 AND receipt_id = $2`,
      [generationId, finalizeReceiptId],
    );
    return fact === undefined ? null : MediaImmutableContentPersistenceMapper.toFinalizeFacts(fact);
  }

  public async consumeCurrentEvidence(input: MediaRecordFileReady): Promise<boolean> {
    const [row] = await this.manager.query<unknown[]>(
      `WITH consumed AS (
         UPDATE ${this.schema}.media_finalize_receipts r SET consumed_at = clock_timestamp()
         WHERE r.generation_id = $1 AND r.id = $2 AND EXISTS (
           SELECT 1 FROM ${this.schema}.media_file_finalize_facts f
           WHERE f.generation_id = r.generation_id AND f.receipt_id = r.id
             AND f.verified AND f.exact AND f.current_fence AND f.eligible
         ) RETURNING r.id
       ) SELECT id FROM consumed`,
      [input.generationId, input.finalizeReceiptId],
    );
    return row !== undefined;
  }

  public async completeEffect(generationId: string, evidence: MediaFinalizeFacts): Promise<void> {
    const [closed] = await this.manager.query<MediaFinalizeCompletionRow[]>(
      `WITH session_completed AS (
         UPDATE ${this.schema}.media_upload_sessions SET state = 'CONSUMED'
         WHERE generation_id = $1 AND id = $2 AND state = 'VERIFIED' RETURNING id
       ), intent_completed AS (
         UPDATE ${this.schema}.media_effect_intents SET state = 'COMPLETED'
         WHERE generation_id = $1 AND id = $3 AND session_id = $2
           AND stage = 'FINALIZE' AND state = 'PENDING' RETURNING id
       ), fence_completed AS (
         UPDATE ${this.schema}.media_stage_fences SET state = 'COMPLETED'
         WHERE generation_id = $1 AND intent_id = $3 AND stage = 'FINALIZE'
           AND state = 'ACTIVE' RETURNING generation_id
       )
       SELECT EXISTS (SELECT 1 FROM session_completed) AS session_completed,
              EXISTS (SELECT 1 FROM intent_completed) AS intent_completed,
              EXISTS (SELECT 1 FROM fence_completed) AS fence_completed`,
      [generationId, evidence.sessionId, evidence.intentId],
    );
    if (!closed?.session_completed || !closed.intent_completed || !closed.fence_completed) {
      throw new Error('Media FINALIZE completion lost its locked state.');
    }
  }
}
