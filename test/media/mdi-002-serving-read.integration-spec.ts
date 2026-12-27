import { randomUUID } from 'node:crypto';

import type { MediaFileGenerationRef } from '../../src/modules/media/application/contracts/media-immutable-content.contracts';
import type { MediaFileKind } from '../../src/modules/media/application/contracts/media-source.contracts';
import { TypeOrmMediaImmutableContentFactory } from '../../src/modules/media/infrastructure/persistence/typeorm-media-immutable-content.factory';
import { TypeOrmMediaServingReadFactory } from '../../src/modules/media/infrastructure/persistence/typeorm-media-serving-read.factory';

import {
  type MediaTestDatabase,
  makeMediaDraft,
  readAdmittedFixture,
  startMediaTestDatabase,
} from './mdi-001.fixture';

describe('MDI-002 Media manager-bound serving read', () => {
  let database: MediaTestDatabase;

  beforeAll(async () => {
    database = await startMediaTestDatabase();
  });

  afterAll(async () => {
    await database?.close();
  });

  it('refuses a global manager and fails closed for an absent exact immutable tuple', async () => {
    expect(() => TypeOrmMediaServingReadFactory.withManager(database.source.manager)).toThrow(
      'Media serving read requires an active transaction manager.',
    );

    await database.source.transaction(async (manager) => {
      const reader = TypeOrmMediaServingReadFactory.withManager(manager);
      await expect(reader.readExactForServing(absentTuple())).resolves.toEqual({ kind: 'ABSENT' });
    });
  });

  it('admits a sanitized immutable TEXT document only through the active transaction manager', async () => {
    const draft = await makeMediaDraft(database, ['TEXT']);
    const reference = await database.source.transaction(async (manager) => {
      const admitted = await readAdmittedFixture(manager, database, draft);
      const created = await TypeOrmMediaImmutableContentFactory.withAdmittedTransaction(
        manager,
        admitted,
      ).reserveText({ idempotencyKey: randomUUID(), markdown: 'A protected **lesson**.' });
      if (
        created.kind !== 'CREATED' ||
        created.reference.kind !== 'TEXT' ||
        typeof created.reference.contentRef !== 'string' ||
        typeof created.reference.bindingVersion !== 'number'
      ) {
        throw new Error('Expected a created immutable TEXT reference.');
      }
      return created.reference;
    });

    await database.source.transaction(async (manager) => {
      const admitted = await readAdmittedFixture(manager, database, draft);
      const reader = TypeOrmMediaServingReadFactory.withManager(manager);
      await expect(
        reader.readExactForServing({
          courseId: admitted.association.courseId,
          authorizedContentRevisionId: admitted.association.courseRevisionId,
          stableLessonId: admitted.association.stableLessonId,
          contentProvenanceId: admitted.association.contentProvenanceId,
          contentRef: reference.contentRef,
          contentKind: 'TEXT',
          lessonContentVersion: reference.bindingVersion,
        }),
      ).resolves.toMatchObject({ kind: 'READY_TEXT' });
    });
  });

  it.each(['VIDEO', 'PDF'] as const)(
    'exposes a READY_FILE %s descriptor only after the recorder commits matching durable evidence',
    async (kind) => {
      const file = await reserveFile(database, kind);
      const receiptId = await seedAndRecordDurableFinalize(database, file);

      await database.source.transaction(async (manager) => {
        const reader = TypeOrmMediaServingReadFactory.withManager(manager);
        await expect(reader.readExactForServing(file.tuple)).resolves.toEqual({
          kind: 'READY_FILE',
          file: {
            generationId: file.reference.generationId,
            receiptId,
            objectIdentity: file.objectIdentity,
            sha256: file.sha256,
            byteLength: file.byteLength,
          },
        });
      });
    },
  );

  it('fails closed when a matching immutable file tuple has no committed finalization receipt', async () => {
    const file = await reserveFile(database, 'VIDEO');
    await database.source.transaction(async (manager) => {
      const reader = TypeOrmMediaServingReadFactory.withManager(manager);
      await expect(reader.readExactForServing(file.tuple)).resolves.toEqual({ kind: 'NOT_READY' });
    });
  });
});

interface ReservedFile {
  readonly tuple: {
    readonly courseId: string;
    readonly authorizedContentRevisionId: string;
    readonly stableLessonId: string;
    readonly contentProvenanceId: string;
    readonly contentRef: string;
    readonly contentKind: MediaFileKind;
    readonly lessonContentVersion: number;
  };
  readonly reference: MediaFileGenerationRef;
  readonly sessionId: string;
  readonly allocationId: string;
  readonly objectIdentity: string;
  readonly sha256: string;
  readonly byteLength: number;
}

async function reserveFile(
  database: MediaTestDatabase,
  kind: MediaFileKind,
): Promise<ReservedFile> {
  const draft = await makeMediaDraft(database, [kind]);
  return database.source.transaction(async (manager) => {
    const admitted = await readAdmittedFixture(manager, database, draft);
    const sha256 = 'c'.repeat(64);
    const byteLength = 211;
    const reserved = await TypeOrmMediaImmutableContentFactory.withAdmittedTransaction(
      manager,
      admitted,
    ).reserveFile({
      idempotencyKey: randomUUID(),
      kind,
      expectedPresentationVersion: 0,
      expectedByteLength: byteLength,
      expectedSha256: sha256,
      expiresAt: new Date(Date.now() + 600_000),
    });
    if (reserved.kind !== 'CREATED') throw new Error('Expected a created file reservation.');
    const rows: readonly { readonly final_object_identity: string }[] = await manager.query(
      `SELECT final_object_identity FROM ${database.schema}.media_upload_sessions WHERE id = $1`,
      [reserved.sessionId],
    );
    if (rows.length !== 1 || typeof rows[0]?.final_object_identity !== 'string')
      throw new Error('Expected the reserved file session.');
    return {
      tuple: {
        courseId: admitted.association.courseId,
        authorizedContentRevisionId: admitted.association.courseRevisionId,
        stableLessonId: admitted.association.stableLessonId,
        contentProvenanceId: admitted.association.contentProvenanceId,
        contentRef: reserved.reference.contentRef,
        contentKind: kind,
        lessonContentVersion: reserved.reference.bindingVersion,
      },
      reference: reserved.reference,
      sessionId: reserved.sessionId,
      allocationId: reserved.initialIntentId,
      objectIdentity: rows[0].final_object_identity,
      sha256,
      byteLength,
    };
  });
}

/** Test-only trusted-finalizer fixture: it writes the real durable schema, then exercises the recorder. */
async function seedAndRecordDurableFinalize(
  database: MediaTestDatabase,
  file: ReservedFile,
): Promise<string> {
  const receiptId = randomUUID();
  const intentId = randomUUID();
  const sourceIdentity = `fixture-source:${randomUUID()}`;
  await database.observer.transaction(async (manager) => {
    await manager.query(
      `UPDATE ${database.schema}.media_upload_sessions SET state = 'VERIFIED',
       verified_source_identity = $2, verified_adapter_version = 'test-fixture/v1',
       verified_sha256 = $3, verified_byte_length = $4 WHERE id = $1`,
      [file.sessionId, sourceIdentity, file.sha256, file.byteLength],
    );
    await manager.query(
      `UPDATE ${database.schema}.media_effect_intents SET state = 'COMPLETED' WHERE id = $1`,
      [file.allocationId],
    );
    await manager.query(
      `INSERT INTO ${database.schema}.media_effect_intents
       (id, generation_id, session_id, stage, staging_identity, final_object_identity, expected_sha256,
        expected_byte_length, expected_content_version, correlation_id, payload_version, state)
       SELECT $1, g.id, $2, 'FINALIZE', s.staging_identity, s.final_object_identity, $3, $4,
              g.expected_content_version, $5, 1, 'PENDING'
       FROM ${database.schema}.media_immutable_content g
       JOIN ${database.schema}.media_upload_sessions s ON s.id = $2
       WHERE g.id = $6`,
      [
        intentId,
        file.sessionId,
        file.sha256,
        file.byteLength,
        randomUUID(),
        file.reference.generationId,
      ],
    );
    await manager.query(
      `INSERT INTO ${database.schema}.media_stage_fences
       (generation_id, stage, intent_id, token, attempt, expires_at, state)
       VALUES ($1, 'FINALIZE', $2, 1, 1, clock_timestamp() + interval '10 minutes', 'ACTIVE')`,
      [file.reference.generationId, intentId],
    );
    await manager.query(
      `INSERT INTO ${database.schema}.media_finalize_receipts
       (id, generation_id, session_id, intent_id, stage, fence_token, source_identity, object_identity,
        sha256, byte_length, expected_content_version, verifier, status)
       VALUES ($1,$2,$3,$4,'FINALIZE',1,$5,$6,$7,$8,0,'MEDIA_FINALIZER','VERIFIED')`,
      [
        receiptId,
        file.reference.generationId,
        file.sessionId,
        intentId,
        sourceIdentity,
        file.objectIdentity,
        file.sha256,
        file.byteLength,
      ],
    );
  });
  await expect(
    new TypeOrmMediaImmutableContentFactory(database.source).recordReady({
      generationId: file.reference.generationId,
      finalizeReceiptId: receiptId,
    }),
  ).resolves.toEqual({ kind: 'RECORDED', reference: file.reference });
  return receiptId;
}

function absentTuple() {
  return {
    courseId: randomUUID(),
    authorizedContentRevisionId: randomUUID(),
    stableLessonId: randomUUID(),
    contentProvenanceId: randomUUID(),
    contentRef: `opaque:${randomUUID()}`,
    contentKind: 'VIDEO' as const,
    lessonContentVersion: 1,
  };
}
