import { Socket } from 'node:net';

import { Client } from 'pg';
import type { DataSource, QueryRunner } from 'typeorm';

import type { Optional } from '#shared/types/absence.types';
import type { MediaProtectedFileDescriptor } from '../../application/interfaces/media-protected-file-reader.port';
import { mediaPostgresSchema } from './media-postgres-schema';

const ADAPTER_IDENTITY = 'postgres-bytea/v1';
const MAX_POOL_CHECKOUT_MS = 2_000;
// Allow time for a server statement timeout to reach a healthy client.
const CLIENT_OPERATION_TIMEOUT_MS = 3_000;
const READ_LIFETIME_MS = 75_000;
const SERVER_TRANSACTION_TIMEOUT_MS = 80_000;

interface VerifiedObjectRow {
  readonly outcome: 'READY' | 'OBJECT_ABSENT' | 'UNAVAILABLE';
}

interface ByteSliceRow {
  readonly chunk: Buffer;
}

interface ReadViewOptions {
  readonly runner: QueryRunner;
  readonly client: Client;
  readonly schema: string;
  readonly generationId: string;
  readonly deadline: number;
  readonly releaseSlot: () => void;
}

export type PostgresMediaProtectedFileReadViewResult =
  | { readonly kind: 'READY'; readonly view: PostgresMediaProtectedFileReadView }
  | { readonly kind: 'OBJECT_ABSENT' | 'UNAVAILABLE' };

/** Holds the read-only PostgreSQL snapshot shared by integrity checks and byte slices. */
export class PostgresMediaProtectedFileReadView {
  private closing: Optional<Promise<void>>;
  private retiring: Optional<Promise<void>>;

  private constructor(private readonly options: ReadViewOptions) {}

  /** Requires explicit finite checkout on the qualified single-primary pool. */
  public static supports(dataSource: DataSource): boolean {
    const { options } = dataSource;
    if (
      !dataSource.isInitialized ||
      options.type !== 'postgres' ||
      options.replication !== undefined
    ) {
      return false;
    }
    const timeout = options.connectTimeoutMS;
    const overrides: unknown = options.extra;
    // The pool runs its checkout hooks after clearing its connection timer.
    return (
      timeout !== undefined &&
      Number.isInteger(timeout) &&
      timeout > 0 &&
      timeout <= MAX_POOL_CHECKOUT_MS &&
      !(
        typeof overrides === 'object' &&
        overrides !== null &&
        ('connectionTimeoutMillis' in overrides ||
          'onConnect' in overrides ||
          'verify' in overrides)
      )
    );
  }

  /** Binds the exact committed generation and hashes its current BYTEA before issuing a view. */
  public static async verify(
    dataSource: DataSource,
    descriptor: MediaProtectedFileDescriptor,
    setupSignal: AbortSignal,
    releaseSlot: () => void,
  ): Promise<PostgresMediaProtectedFileReadViewResult> {
    const deadline = performance.now() + READ_LIFETIME_MS;
    let runner: Optional<QueryRunner>;
    let view: Optional<PostgresMediaProtectedFileReadView>;
    let handedOff = false;
    const abortSetup = (): void => {
      void view?.discard().catch(() => undefined);
    };
    try {
      runner = dataSource.createQueryRunner('master');
      const schema = mediaPostgresSchema(runner.manager);
      const client: unknown = await runner.connect();
      if (!(client instanceof Client) || !(client.connection.stream instanceof Socket)) {
        return { kind: 'UNAVAILABLE' };
      }
      view = new PostgresMediaProtectedFileReadView({
        runner,
        client,
        schema,
        generationId: descriptor.generationId,
        deadline,
        releaseSlot,
      });
      setupSignal.addEventListener('abort', abortSetup, { once: true });
      if (setupSignal.aborted) return { kind: 'UNAVAILABLE' };

      await runner.startTransaction('REPEATABLE READ');
      // The server ends independently abandoned transactions, including idle ones.
      await runner.query(`SET TRANSACTION READ ONLY;
        SET LOCAL lock_timeout = '1s';
        SET LOCAL statement_timeout = '5s';
        SET LOCAL transaction_timeout = '${SERVER_TRANSACTION_TIMEOUT_MS}ms'`);
      if (setupSignal.aborted) return { kind: 'UNAVAILABLE' };

      const [row] = await runner.manager.query<VerifiedObjectRow[]>(exactObjectQuery(schema), [
        descriptor.generationId,
        descriptor.receiptId,
        descriptor.objectIdentity,
        descriptor.contentKind,
        descriptor.sha256,
        descriptor.byteLength,
        ADAPTER_IDENTITY,
      ]);
      if (setupSignal.aborted) return { kind: 'UNAVAILABLE' };
      if (row?.outcome === 'OBJECT_ABSENT') return { kind: 'OBJECT_ABSENT' };
      if (row?.outcome !== 'READY') return { kind: 'UNAVAILABLE' };

      // Integrity hashes the whole BYTEA on the server; each body query reads one slice.
      await runner.query("SET LOCAL statement_timeout = '2s'");
      if (setupSignal.aborted) return { kind: 'UNAVAILABLE' };

      handedOff = true;
      return { kind: 'READY', view };
    } finally {
      try {
        if (!handedOff) {
          if (view === undefined) await releaseRunner(runner, releaseSlot);
          else if (setupSignal.aborted) await view.discard();
          else await view.close();
        }
      } finally {
        setupSignal.removeEventListener('abort', abortSetup);
      }
    }
  }

  public get remainingMs(): number {
    return Math.max(0, Math.floor(this.options.deadline - performance.now()));
  }

  /** Returns one bounded slice of the same row read by the verification query. */
  public async read(start: number, length: number): Promise<Buffer> {
    const remainingMs = this.remainingMs;
    if (remainingMs === 0) throw new Error('Media read expired.');
    const { runner, schema, generationId } = this.options;
    try {
      const [row] = await withinDeadline(
        runner.manager.query<ByteSliceRow[]>(
          `SELECT pg_catalog.substr(bytes, $2::integer, $3::integer) AS chunk
         FROM ${schema}.media_file_effect_bytes WHERE generation_id = $1`,
          [generationId, start + 1, length],
        ),
        Math.min(remainingMs, CLIENT_OPERATION_TIMEOUT_MS),
      );
      if (!Buffer.isBuffer(row?.chunk) || row.chunk.length !== length || this.remainingMs === 0) {
        throw new Error('Media byte slice unavailable.');
      }
      return row.chunk;
    } catch (error) {
      await this.discard();
      throw error;
    }
  }

  /** Ends the read-only transaction and returns its connection and adapter slot exactly once. */
  public close(): Promise<void> {
    this.closing ??= this.release();
    return this.closing;
  }

  /** Retires a connection with unconfirmed work before releasing the view. */
  public discard(): Promise<void> {
    this.retireConnection();
    return this.close();
  }

  private retireConnection(): void {
    // A released runner no longer owns the client, which may already be reused.
    if (!this.options.runner.isReleased) {
      this.retiring ??= terminateClient(this.options.client);
    }
  }

  private async release(): Promise<void> {
    const { runner, releaseSlot } = this.options;
    try {
      if (this.retiring === undefined && !runner.isReleased && runner.isTransactionActive) {
        await withinDeadline(runner.rollbackTransaction(), CLIENT_OPERATION_TIMEOUT_MS);
      }
    } catch (error) {
      this.retireConnection();
      throw error;
    } finally {
      try {
        if (this.retiring !== undefined) await this.retiring;
      } finally {
        await releaseRunner(runner, releaseSlot);
      }
    }
  }
}

async function terminateClient(client: Client): Promise<void> {
  // end() marks the pg client as non-reusable. Destroy the local socket so
  // even a peer that sends no reply or FIN cannot delay the end notification.
  const ended = client.end();
  client.connection.stream.destroy();
  await ended;
}

async function withinDeadline<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: Optional<NodeJS.Timeout>;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Media PostgreSQL operation expired.')), timeoutMs);
  });
  try {
    return await Promise.race([operation, expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function releaseRunner(
  runner: Optional<QueryRunner>,
  releaseSlot: () => void,
): Promise<void> {
  try {
    await runner?.release();
  } finally {
    releaseSlot();
  }
}

function exactObjectQuery(schema: string): string {
  // A consumed FINALIZE fact can precede the worker acknowledgement. Both phases
  // must name the same current receipt and completed WRITE predecessor.
  return `WITH exact_write AS (
    SELECT g.id AS generation_id, w.operation_key, write_receipt.fence_token
      FROM ${schema}.media_immutable_content g
      JOIN ${schema}.media_finalize_receipts fact
        ON fact.id = g.ready_receipt_id AND fact.generation_id = g.id
      JOIN ${schema}.media_file_finalize_facts proof
        ON proof.receipt_id = fact.id AND proof.generation_id = g.id
      JOIN ${schema}.media_upload_sessions session ON session.id = proof.session_id
      JOIN ${schema}.media_file_effect_work_receipts final_receipt
        ON final_receipt.finalize_receipt_id = fact.id AND final_receipt.generation_id = g.id
        AND final_receipt.session_id = session.id AND final_receipt.stage = 'FINALIZE'
        AND final_receipt.fence_token = fact.fence_token
      JOIN ${schema}.media_file_effect_outbox final_outbox
        ON final_outbox.id = final_receipt.outbox_id AND final_outbox.generation_id = g.id
        AND final_outbox.session_id = session.id AND final_outbox.stage = 'FINALIZE'
        AND final_outbox.operation_key = final_receipt.operation_key
        AND final_outbox.fence_token = final_receipt.fence_token
        AND final_outbox.attempt = final_receipt.attempt
      JOIN ${schema}.media_file_effect_operations finalize
        ON finalize.id = final_outbox.operation_id AND finalize.generation_id = g.id
        AND finalize.session_id = session.id AND finalize.intent_id = fact.intent_id
        AND finalize.stage = 'FINALIZE' AND finalize.operation_key = final_receipt.operation_key
        AND finalize.adapter_identity = $7 AND finalize.source_identity = fact.source_identity
        AND finalize.expected_sha256 = fact.sha256 AND finalize.expected_byte_length = fact.byte_length
      JOIN ${schema}.media_stage_fences final_fence
        ON final_fence.generation_id = g.id AND final_fence.stage = 'FINALIZE'
        AND final_fence.intent_id = fact.intent_id AND final_fence.token = final_receipt.fence_token
        AND final_fence.attempt = final_receipt.attempt
      JOIN ${schema}.media_file_effect_work_receipts write_receipt
        ON write_receipt.id = finalize.predecessor_receipt_id AND write_receipt.generation_id = g.id
        AND write_receipt.session_id = session.id AND write_receipt.stage = 'WRITE'
        AND write_receipt.operation_key = finalize.predecessor_operation_key
        AND write_receipt.status = 'COMPLETED'
      JOIN ${schema}.media_file_effect_outbox write_outbox
        ON write_outbox.id = write_receipt.outbox_id AND write_outbox.generation_id = g.id
        AND write_outbox.session_id = session.id AND write_outbox.stage = 'WRITE'
        AND write_outbox.operation_key = write_receipt.operation_key
        AND write_outbox.fence_token = write_receipt.fence_token
        AND write_outbox.attempt = write_receipt.attempt AND write_outbox.status = 'COMPLETED'
      JOIN ${schema}.media_file_effect_operations w
        ON w.id = write_outbox.operation_id AND w.generation_id = g.id AND w.session_id = session.id
        AND w.stage = 'WRITE' AND w.operation_key = write_receipt.operation_key
        AND w.adapter_identity = $7 AND w.source_identity = fact.source_identity
        AND w.expected_sha256 = fact.sha256 AND w.expected_byte_length = fact.byte_length
        AND w.state = 'COMPLETED'
      JOIN ${schema}.media_effect_intents write_intent
        ON write_intent.id = w.intent_id AND write_intent.generation_id = g.id
        AND write_intent.session_id = session.id AND write_intent.stage = 'WRITE'
        AND write_intent.state = 'COMPLETED' AND write_intent.staging_identity = session.staging_identity
        AND write_intent.final_object_identity = fact.object_identity
        AND write_intent.expected_sha256 = fact.sha256 AND write_intent.expected_byte_length = fact.byte_length
        AND write_intent.expected_content_version = fact.expected_content_version
        AND write_intent.payload_version = 1
      JOIN ${schema}.media_stage_fences write_fence
        ON write_fence.generation_id = g.id AND write_fence.stage = 'WRITE'
        AND write_fence.intent_id = write_intent.id AND write_fence.token = write_receipt.fence_token
        AND write_fence.attempt = write_receipt.attempt AND write_fence.state = 'COMPLETED'
     WHERE g.id = $1 AND fact.id = $2 AND fact.object_identity = $3 AND g.content_kind = $4
       AND fact.sha256 = $5 AND fact.byte_length = $6 AND g.state = 'READY'
       AND proof.verified AND proof.exact AND proof.current_fence AND proof.committed
       AND session.verified_adapter_version = $7
       AND ((finalize.state = 'COMPLETED' AND final_outbox.status = 'COMPLETED' AND final_receipt.status = 'COMPLETED')
        OR (finalize.state = 'PENDING' AND final_outbox.status = 'LEASED' AND final_receipt.status = 'PROOF_READY'))
  )
  SELECT CASE
           WHEN b.generation_id IS NULL THEN 'OBJECT_ABSENT'
           WHEN b.operation_key <> w.operation_key OR b.fence_token <> w.fence_token
             OR b.sha256 <> $5 OR b.byte_length <> $6 THEN 'UNAVAILABLE'
           WHEN pg_catalog.octet_length(b.bytes) <> $6 THEN 'UNAVAILABLE'
           WHEN pg_catalog.encode(pg_catalog.sha256(b.bytes), 'hex') = $5 THEN 'READY'
           ELSE 'UNAVAILABLE'
         END AS outcome
    FROM exact_write w LEFT JOIN ${schema}.media_file_effect_bytes b ON b.generation_id = w.generation_id`;
}
