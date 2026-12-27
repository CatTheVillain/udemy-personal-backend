import { createHash, randomUUID } from 'node:crypto';

import type { MediaFileGenerationRef } from '../../src/modules/media/application/contracts/media-immutable-content.contracts';
import { TypeOrmMediaImmutableContentFactory } from '../../src/modules/media/infrastructure/persistence/typeorm-media-immutable-content.factory';
import { LearningCapturedAcquisitionScopeFactory } from '../../src/modules/learning/infrastructure/persistence/learning-captured-acquisition-scope.factory';
import { insertBindingCourse, newBindingLesson } from '../catalog/catalog-media-binding.fixture';
import { captureFor, type FixtureCourse, type LearningDatabase } from './learning.fixture';

const RACE_FILE_BYTES = Buffer.from('MDI-002 transparent protected race fixture', 'utf8');

export interface ProtectedRaceFileFixture {
  readonly course: FixtureCourse;
  readonly enrollmentTarget: string;
  readonly lessonId: string;
  readonly contentRef: string;
  readonly generationId: string;
  readonly receiptId: string;
  readonly objectIdentity: string;
  readonly sha256: string;
  readonly bytes: Buffer;
}

interface ReservedProtectedRaceFile {
  readonly reference: MediaFileGenerationRef;
  readonly sessionId: string;
  readonly initialIntentId: string;
  readonly objectIdentity: string;
}

/**
 * Test-only local DB setup. It produces a genuine immutable ready generation and
 * CMB seal, but does not represent MDI-003 external finalization or storage I/O.
 */
export async function seedProtectedRaceFile(
  database: LearningDatabase,
  actorId: string,
): Promise<ProtectedRaceFileFixture> {
  const lesson = newBindingLesson('VIDEO');
  const bindingCourse = await insertBindingCourse(database, [lesson], true);
  await database.source.transaction(async (manager) => {
    const [history] = await manager.query<readonly { readonly id: string }[]>(
      `SELECT id FROM ${database.schema}.catalog_course_publication_history
       WHERE course_id = $1 AND published_revision_id = $2`,
      [bindingCourse.courseId, bindingCourse.catalogSnapshotId],
    );
    if (history === undefined) throw new Error('Expected the initial publication history.');
    await manager.query(
      `INSERT INTO ${database.schema}.catalog_course_public_listings (course_id, publication_history_id)
       VALUES ($1, $2)`,
      [bindingCourse.courseId, history.id],
    );
    await manager.query(
      `INSERT INTO ${database.schema}.catalog_course_public_visibility_states
       (course_id, listing_state, listing_reason, restriction_scope, restriction_reason,
        course_version, marker_history_id, source_kind)
       VALUES ($1, 'LISTED', 'NONE', 'NONE', 'NONE', 1, $2, 'INITIAL_MARKER')`,
      [bindingCourse.courseId, history.id],
    );
  });
  const course: FixtureCourse = {
    id: bindingCourse.courseId,
    ownerId: bindingCourse.ownerId,
    revisionId: bindingCourse.catalogSnapshotId,
    version: 1,
    rootId: bindingCourse.catalogSnapshotId,
    lessons: [
      {
        id: lesson.stableLessonId,
        title: 'Race fixture lesson',
        order: 0,
        provenance: requireProvenance(lesson.contentProvenanceId),
      },
    ],
  };
  const sha256 = createHash('sha256').update(RACE_FILE_BYTES).digest('hex');
  const enrollment = await database.source.transaction(async (manager) => {
    const result = await LearningCapturedAcquisitionScopeFactory.withManager({
      manager,
    }).scope.grantCapturedAcquisition.grantCapturedAcquisition(captureFor(actorId, course));
    if (result.outcome !== 'CREATED') throw new Error('Expected a captured test enrollment.');
    return result.enrollmentId;
  });

  const reserved = await database.source.transaction(async (manager) => {
    const content = TypeOrmMediaImmutableContentFactory.withAdmittedTransaction(manager, {
      actorId: bindingCourse.ownerId,
      ownerId: bindingCourse.ownerId,
      association: {
        courseId: bindingCourse.courseId,
        courseRevisionId: bindingCourse.catalogSnapshotId,
        stableLessonId: lesson.stableLessonId,
        contentProvenanceId: requireProvenance(lesson.contentProvenanceId),
      },
      contentKind: 'VIDEO',
    });
    const result = await content.reserveFile({
      idempotencyKey: randomUUID(),
      kind: 'VIDEO',
      expectedPresentationVersion: 0,
      expectedSha256: sha256,
      expectedByteLength: RACE_FILE_BYTES.length,
      expiresAt: new Date(Date.now() + 600_000),
    });
    if (result.kind !== 'CREATED')
      throw new Error(`Expected created file reservation, got ${result.kind}.`);
    const [session] = await manager.query<readonly { readonly final_object_identity: string }[]>(
      `SELECT final_object_identity FROM ${database.schema}.media_upload_sessions WHERE id = $1`,
      [result.sessionId],
    );
    if (session === undefined || typeof session.final_object_identity !== 'string')
      throw new Error('Expected the reserved upload session.');
    return { ...result, objectIdentity: session.final_object_identity };
  });

  const receiptId = await seedTrustedLocalReady(database, reserved, sha256);
  await database.source.transaction(async (manager) => {
    await manager.query(
      `INSERT INTO ${database.schema}.catalog_media_bindings
       (catalog_snapshot_id, stable_lesson_id, content_provenance_id, content_ref, lesson_content_version, content_kind)
       VALUES ($1, $2, $3, $4, $5, 'VIDEO')`,
      [
        bindingCourse.catalogSnapshotId,
        lesson.stableLessonId,
        requireProvenance(lesson.contentProvenanceId),
        reserved.reference.contentRef,
        reserved.reference.bindingVersion,
      ],
    );
    await manager.query(
      `INSERT INTO ${database.schema}.catalog_media_binding_seals
       (catalog_snapshot_id, membership_count, binding_count, absence_count) VALUES ($1, 1, 1, 0)`,
      [bindingCourse.catalogSnapshotId],
    );
  });

  return {
    course,
    enrollmentTarget: enrollment,
    lessonId: lesson.stableLessonId,
    contentRef: reserved.reference.contentRef,
    generationId: reserved.reference.generationId,
    receiptId,
    objectIdentity: reserved.objectIdentity,
    sha256,
    bytes: RACE_FILE_BYTES,
  };
}

function requireProvenance(value: string | null): string {
  if (value === null) throw new Error('Expected the VIDEO lesson provenance.');
  return value;
}

async function seedTrustedLocalReady(
  database: LearningDatabase,
  reserved: ReservedProtectedRaceFile,
  sha256: string,
): Promise<string> {
  const receiptId = randomUUID();
  const finalizeIntentId = randomUUID();
  const sourceIdentity = `test-race-fixture:${randomUUID()}`;
  await database.source.transaction(async (manager) => {
    await manager.query(
      `UPDATE ${database.schema}.media_upload_sessions SET state = 'VERIFIED', verified_source_identity = $2,
       verified_adapter_version = 'test-fixture/v1', verified_sha256 = $3, verified_byte_length = $4 WHERE id = $1`,
      [reserved.sessionId, sourceIdentity, sha256, RACE_FILE_BYTES.length],
    );
    await manager.query(
      `UPDATE ${database.schema}.media_effect_intents SET state = 'COMPLETED' WHERE id = $1`,
      [reserved.initialIntentId],
    );
    await manager.query(
      `INSERT INTO ${database.schema}.media_effect_intents
       (id, generation_id, session_id, stage, staging_identity, final_object_identity, expected_sha256, expected_byte_length, expected_content_version, correlation_id, payload_version, state)
       SELECT $1, g.id, $2, 'FINALIZE', s.staging_identity, s.final_object_identity, $3, $4, g.expected_content_version, $5, 1, 'PENDING'
       FROM ${database.schema}.media_immutable_content g JOIN ${database.schema}.media_upload_sessions s ON s.id = $2 WHERE g.id = $6`,
      [
        finalizeIntentId,
        reserved.sessionId,
        sha256,
        RACE_FILE_BYTES.length,
        randomUUID(),
        reserved.reference.generationId,
      ],
    );
    await manager.query(
      `INSERT INTO ${database.schema}.media_stage_fences (generation_id, stage, intent_id, token, attempt, expires_at, state)
       VALUES ($1, 'FINALIZE', $2, 1, 1, clock_timestamp() + interval '10 minutes', 'ACTIVE')`,
      [reserved.reference.generationId, finalizeIntentId],
    );
    await manager.query(
      `INSERT INTO ${database.schema}.media_finalize_receipts
       (id, generation_id, session_id, intent_id, stage, fence_token, source_identity, object_identity, sha256, byte_length, expected_content_version, verifier, status)
       VALUES ($1, $2, $3, $4, 'FINALIZE', 1, $5, $6, $7, $8, 0, 'MEDIA_FINALIZER', 'VERIFIED')`,
      [
        receiptId,
        reserved.reference.generationId,
        reserved.sessionId,
        finalizeIntentId,
        sourceIdentity,
        reserved.objectIdentity,
        sha256,
        RACE_FILE_BYTES.length,
      ],
    );
  });
  const recorded = await new TypeOrmMediaImmutableContentFactory(database.source).recordReady({
    generationId: reserved.reference.generationId,
    finalizeReceiptId: receiptId,
  });
  if (recorded.kind !== 'RECORDED')
    throw new Error(`Expected recorded file readiness, got ${recorded.kind}.`);
  return receiptId;
}
