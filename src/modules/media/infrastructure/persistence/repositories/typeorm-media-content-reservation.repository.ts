import { randomUUID } from 'node:crypto';

import type { EntityManager } from 'typeorm';

import type {
  MediaReserveFileResult,
  MediaReserveTextResult,
} from '../../../application/contracts/media-immutable-content.contracts';
import type {
  MediaPreparedFileReservation,
  MediaPreparedTextReservation,
  MediaReservationPersistence,
} from '../../../application/interfaces/media-immutable-content.persistence';
import { MediaImmutableContentPersistenceMapper as Mapper } from '../mappers/media-immutable-content.persistence-mapper';
import { mediaPostgresSchema } from '../media-postgres-schema';
import { TypeOrmMediaImmutableContentRepository } from './typeorm-media-immutable-content.repository';
import { TypeOrmMediaPresentationRepository } from './typeorm-media-presentation.repository';

interface MediaReservedFileRows {
  readonly id: string;
  readonly generationId: string;
  readonly intentId: string;
}

export class TypeOrmMediaContentReservationRepository implements MediaReservationPersistence {
  private readonly schema: string;
  private readonly content: TypeOrmMediaImmutableContentRepository;
  private readonly presentation: TypeOrmMediaPresentationRepository;

  public constructor(private readonly manager: EntityManager) {
    this.schema = mediaPostgresSchema(manager);
    this.content = new TypeOrmMediaImmutableContentRepository(manager);
    this.presentation = new TypeOrmMediaPresentationRepository(manager);
  }

  public async reserveFile(
    prepared: MediaPreparedFileReservation,
  ): Promise<MediaReserveFileResult> {
    this.assertActiveAdmission();
    const { scope, input, requestDigest } = prepared;
    if (!(await this.content.hasExactOwner(scope))) return { kind: 'DENIED' };
    await this.presentation.lock(scope.association);
    const existing = await this.content.findReservation(input.idempotencyKey);
    if (existing !== null) {
      if (!Mapper.matchesReservation(existing, scope, requestDigest)) return { kind: 'CONFLICT' };
      const reference = Mapper.toReference(existing);
      if (
        reference.kind === 'TEXT' ||
        existing.session_id === null ||
        existing.initial_intent_id === null
      )
        return { kind: 'UNAVAILABLE' };
      return {
        kind: 'REPLAY',
        reference,
        sessionId: existing.session_id,
        initialIntentId: existing.initial_intent_id,
      };
    }

    const [unexpired] = await this.manager.query<unknown[]>(
      'SELECT 1 WHERE $1::timestamptz > clock_timestamp()',
      [input.expiresAt],
    );
    if (unexpired === undefined) return { kind: 'INVALID' };
    const allocation = await this.content.nextAllocation(scope.association);
    if (allocation === null) return { kind: 'CONFLICT' };
    const row = await this.content.insert({
      id: randomUUID(),
      contentRef: randomUUID(),
      scope,
      allocation,
      idempotencyKey: input.idempotencyKey,
      requestDigest,
      expectedContentVersion: input.expectedPresentationVersion,
      expectedSha256: input.expectedSha256,
      expectedByteLength: input.expectedByteLength,
      document: null,
      textChecksum: null,
    });
    if (row === null) return { kind: 'CONFLICT' };
    const reference = Mapper.toReference(row);
    if (reference.kind === 'TEXT')
      throw new Error('Media reservation returned an invalid file identity.');
    const sessionId = randomUUID();
    const initialIntentId = randomUUID();
    await this.insertFileState(prepared, {
      id: sessionId,
      generationId: row.id,
      intentId: initialIntentId,
    });
    return { kind: 'CREATED', reference, sessionId, initialIntentId };
  }

  public async reserveText(
    prepared: MediaPreparedTextReservation,
  ): Promise<MediaReserveTextResult> {
    this.assertActiveAdmission();
    const { scope, idempotencyKey, requestDigest, document, checksum } = prepared;
    if (!(await this.content.hasExactOwner(scope))) return { kind: 'DENIED' };
    await this.presentation.lock(scope.association);
    const existing = await this.content.findReservation(idempotencyKey);
    if (existing !== null) {
      if (!Mapper.matchesReservation(existing, scope, requestDigest)) return { kind: 'CONFLICT' };
      const reference = Mapper.toReference(existing);
      if (
        reference.kind !== 'TEXT' ||
        existing.session_id !== null ||
        existing.initial_intent_id !== null
      )
        return { kind: 'UNAVAILABLE' };
      return { kind: 'REPLAY', reference };
    }

    const allocation = await this.content.nextAllocation(scope.association);
    if (allocation === null) return { kind: 'CONFLICT' };
    const row = await this.content.insert({
      id: randomUUID(),
      contentRef: randomUUID(),
      scope,
      allocation,
      idempotencyKey,
      requestDigest,
      expectedContentVersion: null,
      expectedSha256: null,
      expectedByteLength: null,
      document,
      textChecksum: checksum,
    });
    if (row === null) return { kind: 'CONFLICT' };
    const reference = Mapper.toReference(row);
    if (reference.kind !== 'TEXT')
      throw new Error('Media reservation returned an invalid TEXT identity.');
    return { kind: 'CREATED', reference };
  }

  private assertActiveAdmission(): void {
    if (!this.manager.queryRunner?.isTransactionActive) {
      throw new Error('Media reservation requires the active owner transaction.');
    }
  }

  private async insertFileState(
    { input, scope }: MediaPreparedFileReservation,
    rows: MediaReservedFileRows,
  ): Promise<void> {
    // Reserved identities are opaque. No provider, locator or external operation is selected.
    const [effect] = await this.manager.query<unknown[]>(
      `WITH opened AS (
         INSERT INTO ${this.schema}.media_upload_sessions
           (id, generation_id, owner_id, staging_identity, final_object_identity,
            expected_sha256, expected_byte_length, expires_at, state)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'OPEN')
         RETURNING id, generation_id, staging_identity, final_object_identity,
                   expected_sha256, expected_byte_length
       ), enqueued_intent AS (
         INSERT INTO ${this.schema}.media_effect_intents
           (id, generation_id, session_id, stage, staging_identity, final_object_identity,
            expected_sha256, expected_byte_length, expected_content_version, correlation_id, payload_version, state)
         SELECT $9, generation_id, id, 'ALLOCATE', staging_identity, final_object_identity,
           expected_sha256, expected_byte_length, $10, $11, 1, 'PENDING'
         FROM opened RETURNING id
       ) SELECT id FROM enqueued_intent`,
      [
        rows.id,
        rows.generationId,
        scope.ownerId,
        randomUUID(),
        randomUUID(),
        input.expectedSha256,
        input.expectedByteLength,
        input.expiresAt,
        rows.intentId,
        input.expectedPresentationVersion,
        randomUUID(),
      ],
    );
    if (effect === undefined)
      throw new Error('Media reservation could not persist its initial intent.');
  }
}
