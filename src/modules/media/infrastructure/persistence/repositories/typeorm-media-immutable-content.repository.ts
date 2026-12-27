import type { Nullable } from '#shared/types/absence.types';
import type { EntityManager } from 'typeorm';

import type {
  MediaActivateContent,
  MediaAdmittedLesson,
  MediaLessonKey,
  MediaReadExactContent,
  MediaReadExactContentResult,
  MediaRecordFileReady,
} from '../../../application/contracts/media-immutable-content.contracts';
import { MEDIA_DOCUMENT_BYTES } from '../../../application/contracts/media-source.contracts';
import type {
  MediaServingExactReadResult,
  MediaServingTrustedTuple,
} from '../../../application/contracts/media-serving-read.contracts';
import type {
  MediaContentReadiness,
  MediaGenerationRepository,
  MediaReadinessGeneration,
} from '../../../application/interfaces/media-immutable-content.persistence';
import type { SanitizedMarkdown } from '../../../domain/media-markdown';
import { isSanitizedMediaMarkdown } from '../../../domain/media-markdown';
import {
  MediaImmutableContentPersistenceMapper as Mapper,
  type MediaContentIdentityRow,
  type MediaContentReservationRow,
  type MediaContentRow,
} from '../mappers/media-immutable-content.persistence-mapper';
import { mediaPostgresSchema } from '../media-postgres-schema';
import { MAX_STORED_MARKDOWN_BYTES } from './typeorm-media-source-association.repository';

export interface MediaContentAllocation {
  readonly binding_version: string;
  readonly ordinal: string;
}

export interface MediaNewImmutableContentRow {
  readonly id: string;
  readonly contentRef: string;
  readonly scope: MediaAdmittedLesson;
  readonly allocation: MediaContentAllocation;
  readonly idempotencyKey: string;
  readonly requestDigest: string;
  readonly expectedContentVersion: Nullable<number>;
  readonly expectedSha256: Nullable<string>;
  readonly expectedByteLength: Nullable<number>;
  readonly document: Nullable<SanitizedMarkdown>;
  readonly textChecksum: Nullable<string>;
}

interface MediaServingRow {
  readonly content_kind: 'TEXT' | 'VIDEO' | 'PDF';
  readonly state: string;
  readonly text_document: unknown;
  readonly generation_id: string;
  readonly receipt_id: Nullable<string>;
  readonly object_identity: Nullable<string>;
  readonly sha256: Nullable<string>;
  readonly byte_length: Nullable<string>;
  readonly proof_present: boolean;
  readonly durable_file_ready: Nullable<boolean>;
}

export class TypeOrmMediaImmutableContentRepository implements MediaGenerationRepository {
  private readonly schema: string;
  private readonly table: string;

  public constructor(private readonly manager: EntityManager) {
    this.schema = mediaPostgresSchema(manager);
    this.table = `${this.schema}.media_immutable_content`;
  }

  /** Checks the immutable tuple only. The outer owner still decides DRAFT admission and locks. */
  public async hasExactOwner(scope: MediaAdmittedLesson): Promise<boolean> {
    const { association, ownerId, contentKind } = scope;
    const [found] = await this.manager.query<unknown[]>(
      `SELECT 1
       FROM ${this.schema}.catalog_courses course
       JOIN ${this.schema}.catalog_course_revisions revision ON revision.course_id = course.id
       JOIN ${this.schema}.catalog_course_revision_lessons lesson ON lesson.course_revision_id = revision.id
       WHERE course.id = $1 AND revision.id = $2 AND lesson.stable_lesson_id = $3
         AND lesson.content_provenance_id COLLATE "C" = $4 AND lesson.media_source_kind = $5
         AND course.owner_id = $6`,
      [
        association.courseId,
        association.courseRevisionId,
        association.stableLessonId,
        association.contentProvenanceId,
        contentKind,
        ownerId,
      ],
    );
    return found !== undefined;
  }

  public async findReservation(key: string): Promise<Nullable<MediaContentReservationRow>> {
    const [row] = await this.manager.query<MediaContentReservationRow[]>(
      `SELECT content.id, content.course_id, content.course_revision_id, content.stable_lesson_id,
         content.content_provenance_id, content.content_kind, content.content_ref, content.binding_version,
         content.owner_id, content.request_digest, session.id AS session_id, intent.id AS initial_intent_id
       FROM ${this.table} content
       LEFT JOIN ${this.schema}.media_upload_sessions session ON session.generation_id = content.id
       LEFT JOIN ${this.schema}.media_effect_intents intent ON intent.generation_id = content.id
         AND intent.session_id = session.id AND intent.stage = 'ALLOCATE'
       WHERE content.idempotency_key = $1`,
      [key],
    );
    return row ?? null;
  }

  /** The caller must first serialize the lesson before computing its next C3 identities. */
  public async nextAllocation(input: MediaLessonKey): Promise<Nullable<MediaContentAllocation>> {
    const [allocation] = await this.manager.query<MediaContentAllocation[]>(
      `SELECT binding_version, ordinal FROM (
         SELECT COALESCE(MAX(binding_version) + 1, 0) AS binding_version,
                COALESCE(MAX(ordinal) + 1, 0) AS ordinal
         FROM ${this.table} WHERE course_id = $1 AND stable_lesson_id = $2
       ) next WHERE binding_version <= 9007199254740991 AND ordinal <= 9007199254740991`,
      [input.courseId, input.stableLessonId],
    );
    return allocation ?? null;
  }

  public async insert(
    input: MediaNewImmutableContentRow,
  ): Promise<Nullable<MediaContentIdentityRow>> {
    const { association, contentKind, ownerId } = input.scope;
    const [row] = await this.manager.query<MediaContentIdentityRow[]>(
      `WITH admitted AS (
         INSERT INTO ${this.table} (
           id, course_id, course_revision_id, stable_lesson_id, content_provenance_id, content_kind,
           owner_id, content_ref, binding_version, ordinal, idempotency_key, request_digest,
           expected_content_version, expected_sha256, expected_byte_length,
           text_document, text_sha256, state, created_at, ready_at
         )
         SELECT $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6::varchar, $7::uuid, $8::uuid,
           $9::bigint, $10::bigint, $11, $12, $13::bigint, $14, $15::int, $16::jsonb, $17,
           CASE WHEN $6::varchar = 'TEXT' THEN 'READY' ELSE 'PENDING' END,
           CURRENT_TIMESTAMP, CASE WHEN $6::varchar = 'TEXT' THEN CURRENT_TIMESTAMP END
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING id, content_kind, content_ref, binding_version
       ) SELECT * FROM admitted`,
      [
        input.id,
        association.courseId,
        association.courseRevisionId,
        association.stableLessonId,
        association.contentProvenanceId,
        contentKind,
        ownerId,
        input.contentRef,
        input.allocation.binding_version,
        input.allocation.ordinal,
        input.idempotencyKey,
        input.requestDigest,
        input.expectedContentVersion,
        input.expectedSha256,
        input.expectedByteLength,
        input.document === null ? null : JSON.stringify(input.document),
        input.textChecksum,
      ],
    );
    return row ?? null;
  }

  public async findReadiness(generationId: string): Promise<Nullable<MediaReadinessGeneration>> {
    return this.readGeneration(generationId, false);
  }

  public async lockReadiness(generationId: string): Promise<Nullable<MediaReadinessGeneration>> {
    return this.readGeneration(generationId, true);
  }

  public async markReady(input: MediaRecordFileReady): Promise<void> {
    const [changed] = await this.manager.query<unknown[]>(
      `WITH completed AS (
         UPDATE ${this.table} SET state = 'READY', ready_at = clock_timestamp(), ready_receipt_id = $2
         WHERE id = $1 AND state = 'PENDING' AND content_kind IN ('VIDEO','PDF')
         RETURNING id
       ) SELECT id FROM completed`,
      [input.generationId, input.finalizeReceiptId],
    );
    if (changed === undefined) throw new Error('Media generation state changed before readiness.');
  }

  public async lockActivation(
    input: MediaActivateContent,
  ): Promise<Nullable<MediaContentReadiness>> {
    const [row] = await this.findExactRows(input, true, input.contentKind, null);
    return row === undefined ? null : Mapper.toContentReadiness(row);
  }

  public async readExact(input: MediaReadExactContent): Promise<MediaReadExactContentResult> {
    const [row] = await this.findExactRows(input, false, null, input.bindingVersion);
    return row === undefined ? { kind: 'ABSENT' } : Mapper.toExactContent(row);
  }

  /** Reads the private serving descriptor from the caller's active authorization manager. */
  public async readExactForServing(
    input: MediaServingTrustedTuple,
  ): Promise<MediaServingExactReadResult> {
    try {
      const [row] = await this.manager.query<MediaServingRow[]>(
        `SELECT g.content_kind, g.state, g.text_document, g.id AS generation_id,
                r.id AS receipt_id, r.object_identity, r.sha256, r.byte_length,
                (proof.receipt_id IS NOT NULL) AS proof_present,
                (proof.verified AND proof.exact AND proof.current_fence AND proof.committed) AS durable_file_ready
           FROM ${this.table} g
           LEFT JOIN ${this.schema}.media_finalize_receipts r
             ON r.id = g.ready_receipt_id AND r.generation_id = g.id
           LEFT JOIN ${this.schema}.media_file_finalize_facts proof
             ON proof.receipt_id = r.id AND proof.generation_id = g.id
          WHERE g.course_id = $1 AND g.course_revision_id = $2 AND g.stable_lesson_id = $3
            AND g.content_provenance_id = $4 AND g.content_ref::text = $5
            AND g.content_kind = $6 AND g.binding_version = $7`,
        [
          input.courseId,
          input.authorizedContentRevisionId,
          input.stableLessonId,
          input.contentProvenanceId,
          input.contentRef,
          input.contentKind,
          input.lessonContentVersion,
        ],
      );
      if (row === undefined) return { kind: 'ABSENT' };
      if (row.state !== 'READY') return { kind: 'NOT_READY' };
      if (row.content_kind === 'TEXT') {
        return isSanitizedMediaMarkdown(row.text_document, MEDIA_DOCUMENT_BYTES)
          ? { kind: 'READY_TEXT', document: row.text_document }
          : { kind: 'NOT_READY' };
      }
      // No durable receipt/proof is a readiness absence; a present proof whose
      // immutable terminal facts do not reconcile is an unsafe serving failure.
      if (row.receipt_id === null || !row.proof_present) return { kind: 'NOT_READY' };
      if (
        row.durable_file_ready !== true ||
        row.object_identity === null ||
        row.sha256 === null ||
        row.byte_length === null
      )
        return { kind: 'UNAVAILABLE' };
      const byteLength = Number(row.byte_length);
      if (!Number.isSafeInteger(byteLength) || byteLength <= 0) return { kind: 'UNAVAILABLE' };
      return {
        kind: 'READY_FILE',
        file: {
          generationId: row.generation_id,
          receiptId: row.receipt_id,
          objectIdentity: row.object_identity,
          sha256: row.sha256,
          byteLength,
        },
      };
    } catch {
      return { kind: 'UNAVAILABLE' };
    }
  }

  private async findExactRows(
    input: MediaReadExactContent | MediaActivateContent,
    lock: boolean,
    kind: Nullable<string>,
    binding: Nullable<number>,
  ): Promise<MediaContentRow[]> {
    const { courseId, courseRevisionId, stableLessonId, contentProvenanceId } = input.association;
    return this.manager.query<MediaContentRow[]>(
      `${this.selectReadiness()}
       WHERE g.content_ref = $1 AND g.course_id = $2 AND g.course_revision_id = $3
         AND g.stable_lesson_id = $4 AND g.content_provenance_id = $5
         AND ($6::varchar IS NULL OR g.content_kind = $6)
         AND ($7::bigint IS NULL OR g.binding_version = $7)
       ${lock ? 'FOR UPDATE OF g' : ''}`,
      [
        input.contentRef,
        courseId,
        courseRevisionId,
        stableLessonId,
        contentProvenanceId,
        kind,
        binding,
      ],
    );
  }

  private async readGeneration(
    generationId: string,
    lock: boolean,
  ): Promise<Nullable<MediaReadinessGeneration>> {
    const [row] = await this.manager.query<MediaContentRow[]>(
      `${this.selectReadiness()} WHERE g.id = $1 ${lock ? 'FOR UPDATE OF g' : ''}`,
      [generationId],
    );
    return row === undefined ? null : Mapper.toReadinessGeneration(row);
  }

  private selectReadiness(): string {
    return `SELECT g.id, g.course_id, g.course_revision_id, g.stable_lesson_id, g.content_provenance_id,
        g.owner_id, g.content_kind, g.content_ref, g.binding_version, g.state, g.ready_receipt_id,
        g.expected_content_version,
        CASE WHEN octet_length(CAST(g.text_document AS text)) <= ${MAX_STORED_MARKDOWN_BYTES}
          THEN g.text_document END AS text_document,
        (g.state = 'READY' AND (g.content_kind = 'TEXT' OR EXISTS (
          SELECT 1 FROM ${this.schema}.media_file_finalize_facts proof
          WHERE proof.receipt_id = g.ready_receipt_id AND proof.generation_id = g.id
            AND proof.verified AND proof.exact AND proof.current_fence AND proof.committed
        ))) AS is_ready
      FROM ${this.table} g`;
  }
}
