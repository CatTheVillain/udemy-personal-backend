import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import type { BindingCourse } from '../catalog/catalog-media-binding.fixture';
import { MDI003_PDF_FIXTURE } from './mdi-003.fixture';
import {
  type MediaTestDatabase,
  makeMediaDraft,
  readAdmittedFixture,
  startMediaTestDatabase,
} from './mdi-001.fixture';
import type {
  MediaFileEffectsDispatchReceipt,
  MediaFileEffectStage,
} from '../../src/modules/media/application/contracts/media-file-effects.contracts';
import type {
  MediaSourceIngressPort,
  MediaSpoolReservation,
} from '../../src/modules/media/application/interfaces/media-source-ingress.port';
import { TypeOrmMediaFileEffectsFactory } from '../../src/modules/media/infrastructure/persistence/typeorm-media-file-effects.factory';
import { TypeOrmMediaImmutableContentFactory } from '../../src/modules/media/infrastructure/persistence/typeorm-media-immutable-content.factory';

interface ReservedFile {
  readonly initialIntentId: string;
  readonly generationId: string;
  readonly sessionId: string;
}

interface StageCounts {
  readonly bytes: number;
  readonly finalFacts: number;
  readonly finalOutbox: number;
  readonly ready: string;
  readonly recoveryProbes: number;
  readonly writeOutbox: number;
}

interface CurrentReceiptRow {
  readonly attempt: number;
  readonly fence_token: string;
  readonly id: string;
  readonly operation_key: string;
  readonly outbox_id: string;
  readonly session_id: string;
  readonly stage: MediaFileEffectStage;
}

type ControlledInsertTable =
  'media_file_effect_outbox' | 'media_finalize_receipts' | 'media_file_effect_recovery_probes';
type RecoverableEffectStage = 'WRITE' | 'FINALIZE';

describe('MDI-003 PostgreSQL rollback controls for later durable stages', () => {
  let database: MediaTestDatabase;

  beforeAll(async () => {
    database = await startMediaTestDatabase();
  });

  afterAll(async () => {
    await database?.close();
  });

  it('rolls back WRITE dispatch creation when its durable outbox insert fails', async () => {
    const reserved = await reservePdf();
    const effects = effectFactory();
    const allocate = await enqueue(effects, reserved);

    await installAbortBeforeInsert('media_file_effect_outbox', reserved.generationId, 'WRITE');
    try {
      await expect(effects.consume(allocate)).resolves.toEqual({ kind: 'UNAVAILABLE' });
    } finally {
      await removeAbortBeforeInsert('media_file_effect_outbox');
    }

    await expect(stageCounts(reserved.generationId)).resolves.toMatchObject({
      bytes: 0,
      finalOutbox: 0,
      ready: 'PENDING',
      writeOutbox: 0,
    });

    await expect(effects.consume(allocate)).resolves.toMatchObject({ kind: 'COMPLETED' });
    await expect(stageCounts(reserved.generationId)).resolves.toMatchObject({ writeOutbox: 1 });
  });

  it('rolls back the WRITE byte mutation when FINALIZE dispatch creation fails', async () => {
    const reserved = await reservePdf();
    const effects = effectFactory();
    const allocate = await enqueue(effects, reserved);
    await expect(effects.consume(allocate)).resolves.toMatchObject({ kind: 'COMPLETED' });
    const write = await recoverStage(effects, reserved.generationId, 'WRITE');

    await installAbortBeforeInsert('media_file_effect_outbox', reserved.generationId, 'FINALIZE');
    try {
      await expect(effects.consume(write)).resolves.toEqual({ kind: 'UNAVAILABLE' });
    } finally {
      await removeAbortBeforeInsert('media_file_effect_outbox');
    }

    await expect(stageCounts(reserved.generationId)).resolves.toMatchObject({
      bytes: 0,
      finalOutbox: 0,
      ready: 'PENDING',
      writeOutbox: 1,
    });

    await expect(effects.consume(write)).resolves.toMatchObject({ kind: 'COMPLETED' });
    await expect(stageCounts(reserved.generationId)).resolves.toMatchObject({
      bytes: 1,
      finalOutbox: 1,
      ready: 'PENDING',
    });
  });

  it('rolls back FINALIZE proof creation before recordReady can observe it', async () => {
    const reserved = await reservePdf();
    const effects = effectFactory();
    const finalize = await prepareFinalize(effects, reserved);

    await installAbortBeforeInsert('media_finalize_receipts', reserved.generationId);
    try {
      await expect(effects.consume(finalize)).resolves.toEqual({ kind: 'UNAVAILABLE' });
    } finally {
      await removeAbortBeforeInsert('media_finalize_receipts');
    }

    await expect(stageCounts(reserved.generationId)).resolves.toMatchObject({
      bytes: 1,
      finalFacts: 0,
      ready: 'PENDING',
    });

    await expect(effects.consume(finalize)).resolves.toMatchObject({
      kind: 'COMPLETED',
      ready: { kind: 'RECORDED' },
    });
    await expect(stageCounts(reserved.generationId)).resolves.toMatchObject({
      bytes: 1,
      finalFacts: 1,
      ready: 'READY',
    });
  });

  it('does not release a receipt or observe a target when recovery-probe persistence fails', async () => {
    const reserved = await reservePdf();
    const effects = effectFactory();
    const allocate = await enqueue(effects, reserved);
    await expect(effects.consume(allocate)).resolves.toMatchObject({ kind: 'COMPLETED' });

    await installAbortBeforeInsert('media_file_effect_recovery_probes', reserved.generationId);
    try {
      await expect(
        effects.recover({ generationId: reserved.generationId, stage: 'WRITE' }),
      ).resolves.toEqual({ kind: 'UNAVAILABLE' });
    } finally {
      await removeAbortBeforeInsert('media_file_effect_recovery_probes');
    }

    await expect(stageCounts(reserved.generationId)).resolves.toMatchObject({
      bytes: 0,
      finalFacts: 0,
      ready: 'PENDING',
      recoveryProbes: 0,
      writeOutbox: 1,
    });
    const current = await currentReceipt(reserved.generationId, 'WRITE');
    await expect(effects.consume(current)).resolves.toMatchObject({ kind: 'COMPLETED' });
  });

  function effectFactory(): TypeOrmMediaFileEffectsFactory {
    return new TypeOrmMediaFileEffectsFactory(database.source, new ExactIngress());
  }

  async function reservePdf(): Promise<ReservedFile> {
    const draft: BindingCourse = await makeMediaDraft(database, ['PDF']);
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
      throw new Error('Expected an admitted PDF fixture.');
    return {
      generationId: result.reference.generationId,
      initialIntentId: result.initialIntentId,
      sessionId: result.sessionId,
    };
  }

  async function enqueue(
    effects: TypeOrmMediaFileEffectsFactory,
    reserved: ReservedFile,
  ): Promise<MediaFileEffectsDispatchReceipt> {
    const result = await effects.enqueueReservedFile({
      generationId: reserved.generationId,
      sessionId: reserved.sessionId,
      initialIntentId: reserved.initialIntentId,
      kind: 'PDF',
      body: Readable.from([MDI003_PDF_FIXTURE.bytes]),
    });
    if (result.kind !== 'ENQUEUED') throw new Error('Expected an ALLOCATE receipt.');
    return result.receipt;
  }

  async function prepareFinalize(
    effects: TypeOrmMediaFileEffectsFactory,
    reserved: ReservedFile,
  ): Promise<MediaFileEffectsDispatchReceipt> {
    const allocate = await enqueue(effects, reserved);
    await expect(effects.consume(allocate)).resolves.toMatchObject({ kind: 'COMPLETED' });
    const write = await recoverStage(effects, reserved.generationId, 'WRITE');
    await expect(effects.consume(write)).resolves.toMatchObject({ kind: 'COMPLETED' });
    return recoverStage(effects, reserved.generationId, 'FINALIZE');
  }

  async function recoverStage(
    effects: TypeOrmMediaFileEffectsFactory,
    generationId: string,
    stage: RecoverableEffectStage,
  ): Promise<MediaFileEffectsDispatchReceipt> {
    const result = await effects.recover({ generationId, stage });
    if (result.kind !== 'RECOVERED') throw new Error(`Expected a ${stage} receipt.`);
    return result.receipt;
  }

  async function installAbortBeforeInsert(
    table: ControlledInsertTable,
    generationId: string,
    stage?: RecoverableEffectStage,
  ): Promise<void> {
    const stagePredicate = stage === undefined ? '' : ` AND NEW.stage = '${stage}'`;
    await database.observer
      .query(`CREATE FUNCTION ${database.schema}.mdi003_abort_before_insert() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.generation_id::text = TG_ARGV[0]${stagePredicate} THEN
          RAISE EXCEPTION 'MDI-003 controlled durable insert rollback' USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
      END; $$`);
    await database.observer
      .query(`CREATE TRIGGER mdi003_abort_before_insert BEFORE INSERT ON ${database.schema}.${table}
      FOR EACH ROW EXECUTE FUNCTION ${database.schema}.mdi003_abort_before_insert('${generationId}')`);
  }

  async function removeAbortBeforeInsert(table: ControlledInsertTable): Promise<void> {
    await database.observer.query(
      `DROP TRIGGER IF EXISTS mdi003_abort_before_insert ON ${database.schema}.${table}`,
    );
    await database.observer.query(
      `DROP FUNCTION IF EXISTS ${database.schema}.mdi003_abort_before_insert()`,
    );
  }

  function stageCounts(generationId: string): Promise<StageCounts> {
    return database.observer
      .query(
        `SELECT
          (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_bytes WHERE generation_id=$1) AS bytes,
          (SELECT count(*)::integer FROM ${database.schema}.media_finalize_receipts WHERE generation_id=$1) AS "finalFacts",
          (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_outbox WHERE generation_id=$1 AND stage='FINALIZE') AS "finalOutbox",
          (SELECT state FROM ${database.schema}.media_immutable_content WHERE id=$1) AS ready,
          (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_recovery_probes WHERE generation_id=$1) AS "recoveryProbes",
          (SELECT count(*)::integer FROM ${database.schema}.media_file_effect_outbox WHERE generation_id=$1 AND stage='WRITE') AS "writeOutbox"`,
        [generationId],
      )
      .then((rows: readonly StageCounts[]) => {
        const row = rows[0];
        if (rows.length !== 1 || row === undefined) throw new Error('Expected stage counts.');
        return row;
      });
  }

  async function currentReceipt(
    generationId: string,
    stage: RecoverableEffectStage,
  ): Promise<MediaFileEffectsDispatchReceipt> {
    const rows: readonly CurrentReceiptRow[] = await database.observer.query(
      `SELECT receipt.id,receipt.outbox_id,receipt.session_id,receipt.stage,receipt.operation_key,
              receipt.fence_token::text,receipt.attempt
       FROM ${database.schema}.media_file_effect_work_receipts receipt
       JOIN ${database.schema}.media_file_effect_outbox outbox ON outbox.id=receipt.outbox_id
       WHERE outbox.generation_id=$1 AND receipt.stage=$2 AND receipt.status='LEASED'
         AND receipt.fence_token=outbox.fence_token AND receipt.attempt=outbox.attempt`,
      [generationId, stage],
    );
    const row = rows[0];
    if (rows.length !== 1 || row === undefined)
      throw new Error(`Expected one current ${stage} receipt.`);
    return {
      attempt: row.attempt,
      fenceToken: Number(row.fence_token),
      generationId,
      operationKey: row.operation_key,
      outboxId: row.outbox_id,
      receiptId: row.id,
      sessionId: row.session_id,
      stage: row.stage,
    };
  }
});

class ExactIngress implements MediaSourceIngressPort {
  public async reserve(): Promise<MediaSpoolReservation> {
    return new ExactReservation();
  }
}

class ExactReservation implements MediaSpoolReservation {
  public async validate(): Promise<{
    readonly kind: 'ok';
    readonly value: { readonly byteLength: number; readonly kind: 'PDF'; readonly sha256: string };
  }> {
    return {
      kind: 'ok',
      value: {
        byteLength: MDI003_PDF_FIXTURE.byteLength,
        kind: 'PDF',
        sha256: MDI003_PDF_FIXTURE.sha256,
      },
    };
  }

  public openReadStream(): Readable {
    return Readable.from([MDI003_PDF_FIXTURE.bytes]);
  }

  public async release(): Promise<void> {}
}
