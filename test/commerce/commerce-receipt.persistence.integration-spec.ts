import { randomBytes, randomUUID } from 'node:crypto';

import { DataSource, QueryRunner } from 'typeorm';

import { CommerceReceipt } from '../../src/modules/commerce/domain/commerce-receipt.types';
import { CommerceReceiptPersistenceMapper } from '../../src/modules/commerce/infrastructure/persistence/mappers/commerce-receipt.persistence-mapper';
import { TypeOrmCommerceReceiptRepository } from '../../src/modules/commerce/infrastructure/persistence/repositories/typeorm-commerce-receipt.repository';
import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import { allocateLoopbackPort, backendPid } from '../fixtures/catalog-publication-lock.fixture';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  IsolatedPostgresPlan,
  IsolatedPostgresRun,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';

const createdAt = '2026-11-04T12:34:56.789Z';
const completedAt = '2026-11-04T12:35:56.789Z';
const provision = {
  kind: 'PROVISION_SUCCESS',
  status: 201,
  code: 'provisioned',
  accountId: 'a252124e-f25f-40aa-b14f-65cbe1695970',
  currencyCode: 'USD',
  initialMinorUnits: 1500,
  createdAt,
} as const;

const wrongOperationPayload = {
  kind: 'RESERVE_PROBLEM',
  status: 404,
  code: 'cart_not_found',
} as const;

const corruptMarker = 'synthetic-receipt-data-never-expose';
const corruptExamples = [
  ['invalid JSON', `{"kind": "${corruptMarker}`],
  ['unknown kind', JSON.stringify({ ...provision, kind: corruptMarker })],
  ['invalid field', JSON.stringify({ ...provision, accountId: corruptMarker })],
  ['invalid instant', JSON.stringify({ ...provision, createdAt: corruptMarker })],
  ['invalid status/code pair', JSON.stringify({ ...provision, code: corruptMarker })],
  [
    'invalid terminal timestamps',
    JSON.stringify({
      kind: 'CAPTURE_SUCCESS',
      status: 200,
      code: 'captured',
      orderId: provision.accountId,
      currencyCode: 'USD',
      totalMinorUnits: 1500,
      reservation: {
        reservationId: provision.accountId,
        attemptId: provision.accountId,
        accountId: provision.accountId,
        reservedAt: createdAt,
        expiresAt: completedAt,
        capturedAt: null,
        releasedAt: null,
        expiredAt: null,
      },
    }),
  ],
  ['valid payload for the wrong operation', JSON.stringify(wrongOperationPayload)],
] as const;

type WinnerDisposition = 'commit' | 'rollback';
type SafeErrorName = 'CommerceReceiptInvariantError' | 'CommerceReceiptPersistenceError';

interface BlockerObservation {
  readonly blocked: boolean;
}

async function expectSafeFailure(
  operation: Promise<unknown>,
  name: SafeErrorName,
  syntheticMarker: string,
): Promise<void> {
  await expect(operation).rejects.toBeInstanceOf(Error);
  await expect(operation).rejects.toHaveProperty('name', name);
  await expect(operation).rejects.not.toHaveProperty('cause');
  await expect(operation).rejects.not.toHaveProperty('driverError');
  await expect(operation).rejects.not.toHaveProperty('query');
  await expect(operation).rejects.not.toHaveProperty('parameters');
  await expect(operation).rejects.not.toThrow(syntheticMarker);
}

function pendingReceipt(): CommerceReceipt {
  return {
    id: randomUUID(),
    actorId: randomUUID(),
    idempotencyKey: randomUUID(),
    operation: 'PROVISION',
    requestFingerprint: randomBytes(32).toString('hex'),
    state: 'PENDING',
    frozenPayload: null,
    createdAt,
    completedAt: null,
    version: 1,
  };
}

function completedReceipt(receipt: CommerceReceipt): CommerceReceipt {
  return { ...receipt, state: 'COMPLETED', frozenPayload: provision, completedAt, version: 2 };
}

async function complete(
  repository: TypeOrmCommerceReceiptRepository,
  receipt: CommerceReceipt,
): Promise<void> {
  await expect(
    repository.complete({
      receiptId: receipt.id,
      payload: provision,
      completedAt,
      expectedVersion: receipt.version,
    }),
  ).resolves.toStrictEqual({ kind: 'COMPLETED', receipt: completedReceipt(receipt) });
}

async function releaseRunner(runner: QueryRunner): Promise<void> {
  try {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
  } finally {
    await runner.release();
  }
}

describe('Commerce receipt persistence on migrated PostgreSQL', () => {
  let plan: IsolatedPostgresPlan;
  let run: IsolatedPostgresRun | undefined;
  let observer: DataSource;

  beforeAll(async () => {
    plan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(
        randomBytes(32).toString('hex'),
        await allocateLoopbackPort(),
      ),
    );
    run = await startIsolatedPostgres(plan);
    await run.migrate({ createDataSource: createIdentityDataSource });
    observer = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await observer.initialize();
  });

  afterAll(async () => {
    try {
      if (observer?.isInitialized) await observer.destroy();
    } finally {
      await run?.cleanup();
    }
  });

  async function assertMigratedCatalogControl(): Promise<void> {
    await expect(tablePresence('catalog_courses')).resolves.toEqual([{ present: true }]);
  }

  function tablePresence(tableName: string): Promise<unknown> {
    return observer.query(
      `SELECT EXISTS (
        SELECT FROM pg_catalog.pg_class table_entry
        JOIN pg_catalog.pg_namespace schema_entry ON schema_entry.oid = table_entry.relnamespace
        WHERE schema_entry.nspname = $1 AND table_entry.relname = $2
          AND table_entry.relkind = 'r'
      ) AS present`,
      [plan.schemaName, tableName],
    );
  }

  it('commerce_receipts table is present', async () => {
    await assertMigratedCatalogControl();
    await expect(tablePresence('commerce_receipts')).resolves.toEqual([{ present: true }]);
  });

  it('commerce_receipts actor/key unique constraint is present', async () => {
    await assertMigratedCatalogControl();
    await expect(
      observer.query(
        `SELECT EXISTS (
          SELECT FROM pg_catalog.pg_constraint unique_entry
          JOIN pg_catalog.pg_class table_entry ON table_entry.oid = unique_entry.conrelid
          JOIN pg_catalog.pg_namespace schema_entry ON schema_entry.oid = table_entry.relnamespace
          WHERE schema_entry.nspname = $1 AND table_entry.relname = 'commerce_receipts'
            AND unique_entry.contype = 'u'
            AND ARRAY(
              SELECT column_entry.attname::text
              FROM unnest(unique_entry.conkey) WITH ORDINALITY AS key_column(attnum, position)
              JOIN pg_catalog.pg_attribute column_entry
                ON column_entry.attrelid = table_entry.oid
                AND column_entry.attnum = key_column.attnum
              ORDER BY key_column.position
            ) = ARRAY['actor_id', 'idempotency_key']
        ) AS present`,
        [plan.schemaName],
      ),
    ).resolves.toEqual([{ present: true }]);
  });

  it('commerce_receipts deferred pending-receipt constraint trigger is present', async () => {
    await assertMigratedCatalogControl();
    await expect(
      observer.query(
        `SELECT EXISTS (
          SELECT FROM pg_catalog.pg_trigger trigger_entry
          JOIN pg_catalog.pg_class table_entry ON table_entry.oid = trigger_entry.tgrelid
          JOIN pg_catalog.pg_namespace schema_entry ON schema_entry.oid = table_entry.relnamespace
          WHERE schema_entry.nspname = $1 AND table_entry.relname = 'commerce_receipts'
            AND NOT trigger_entry.tgisinternal AND trigger_entry.tgconstraint <> 0
            AND trigger_entry.tgdeferrable AND trigger_entry.tginitdeferred
            AND trigger_entry.tgenabled IN ('O', 'A')
        ) AS present`,
        [plan.schemaName],
      ),
    ).resolves.toEqual([{ present: true }]);
  });

  it('requires receipt identity and state columns and permits nullable frozen payload TEXT', async () => {
    await expect(
      observer.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'commerce_receipts' AND is_nullable = 'NO'
          ORDER BY column_name`,
        [plan.schemaName],
      ),
    ).resolves.toStrictEqual([
      { column_name: 'actor_id' },
      { column_name: 'created_at' },
      { column_name: 'id' },
      { column_name: 'idempotency_key' },
      { column_name: 'operation' },
      { column_name: 'request_fingerprint' },
      { column_name: 'state' },
      { column_name: 'version' },
    ]);
    await expect(
      observer.query(
        `SELECT data_type, is_nullable FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'commerce_receipts'
            AND column_name = 'frozen_payload_json'`,
        [plan.schemaName],
      ),
    ).resolves.toStrictEqual([{ data_type: 'text', is_nullable: 'YES' }]);
  });

  function receiptTable(): string {
    return `"${plan.schemaName}".commerce_receipts`;
  }

  function readActorKey(source: DataSource, receipt: CommerceReceipt): Promise<unknown> {
    return source.query(
      `SELECT id, actor_id, idempotency_key, operation, request_fingerprint, state,
              frozen_payload_json, created_at, completed_at, version
       FROM ${receiptTable()} WHERE actor_id = $1 AND idempotency_key = $2`,
      [receipt.actorId, receipt.idempotencyKey],
    );
  }

  async function withFreshObserver<Result>(
    operation: (source: DataSource) => Promise<Result>,
  ): Promise<Result> {
    const source = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await source.initialize();
    try {
      return await operation(source);
    } finally {
      await source.destroy();
    }
  }

  async function commitReceipt(receipt: CommerceReceipt): Promise<void> {
    await observer.transaction('READ COMMITTED', async (manager) => {
      const repository = new TypeOrmCommerceReceiptRepository(manager);
      await expect(repository.admit({ receipt })).resolves.toStrictEqual({
        kind: 'INSERTED',
        receipt,
      });
      await complete(repository, receipt);
    });
  }

  async function assertBlockedBy(
    blockedPid: number,
    blockerPid: number,
    blockedWork: Promise<unknown>,
  ): Promise<void> {
    let didFinish = false;
    const observedFinish = blockedWork.then(
      () => {
        didFinish = true;
      },
      () => {
        didFinish = true;
      },
    );
    const deadline = Date.now() + 5_000;
    while (!didFinish && Date.now() < deadline) {
      const rows = await observer.query<readonly BlockerObservation[]>(
        `SELECT $2::int = ANY(pg_blocking_pids(pid)) AS blocked
           FROM pg_catalog.pg_stat_activity
          WHERE pid = $1 AND datname = current_database() AND wait_event_type = 'Lock'`,
        [blockedPid, blockerPid],
      );
      if (rows.some(({ blocked }) => blocked)) return;
      // Polling only yields to the clients. The server's blocker graph is the oracle.
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    if (didFinish) await observedFinish;
    throw new Error('Expected the contender backend to be blocked by the owner backend.');
  }

  it.each<WinnerDisposition>(['commit', 'rollback'])(
    'serializes two overlapping admissions when the first transaction ends with %s',
    async (firstDisposition) => {
      const first = pendingReceipt();
      const second = { ...first, id: randomUUID() };
      const winner = observer.createQueryRunner();
      const contender = observer.createQueryRunner();
      let contention: Promise<unknown> | undefined;

      try {
        await winner.startTransaction('READ COMMITTED');
        await contender.startTransaction('READ COMMITTED');
        await contender.query("SET LOCAL statement_timeout = '10s'");
        const winnerPid = await backendPid(winner);
        const contenderPid = await backendPid(contender);
        expect(contenderPid).not.toBe(winnerPid);

        const winnerRepository = new TypeOrmCommerceReceiptRepository(winner.manager);
        const contenderRepository = new TypeOrmCommerceReceiptRepository(contender.manager);
        await expect(winnerRepository.admit({ receipt: first })).resolves.toStrictEqual({
          kind: 'INSERTED',
          receipt: first,
        });
        const admission = contenderRepository.admit({ receipt: second });
        contention = admission;
        // Keep a rejection observed until the outcome assertion consumes this same promise.
        void admission.catch(() => undefined);
        await assertBlockedBy(contenderPid, winnerPid, admission);

        if (firstDisposition === 'commit') {
          await complete(winnerRepository, first);
          await winner.commitTransaction();
          await expect(admission).resolves.toStrictEqual({
            kind: 'EXACT_REPLAY',
            receipt: completedReceipt(first),
          });
          // An ordinary read could replay but would not retain the winner's row lock.
          await expect(
            observer.query(`SELECT id FROM ${receiptTable()} WHERE id = $1 FOR UPDATE NOWAIT`, [
              first.id,
            ]),
          ).rejects.toMatchObject({ code: '55P03' });
          await expect(
            contenderRepository.admit({
              receipt: { ...second, requestFingerprint: 'b'.repeat(64) },
            }),
          ).resolves.toStrictEqual({ kind: 'MISMATCH' });
        } else {
          await winner.rollbackTransaction();
          await expect(admission).resolves.toStrictEqual({ kind: 'INSERTED', receipt: second });
          await complete(contenderRepository, second);
        }
        await contender.commitTransaction();

        const durable = firstDisposition === 'commit' ? first : second;
        const retry = { ...durable, id: randomUUID() };
        await withFreshObserver(async (source) => {
          await expect(readActorKey(source, durable)).resolves.toEqual([
            expect.objectContaining({ id: durable.id, state: 'COMPLETED', version: 2 }),
          ]);
          await expect(
            source.transaction('READ COMMITTED', (manager) =>
              new TypeOrmCommerceReceiptRepository(manager).admit({ receipt: retry }),
            ),
          ).resolves.toStrictEqual({ kind: 'EXACT_REPLAY', receipt: completedReceipt(durable) });
        });
      } finally {
        try {
          await releaseRunner(winner);
        } finally {
          await contention?.catch(() => undefined);
          await releaseRunner(contender);
        }
      }
    },
  );

  it('returns PENDING_BUSY on exact same-transaction re-entry and leaves one immutable completed winner', async () => {
    const original = pendingReceipt();
    const retry = { ...original, id: randomUUID() };
    await observer.transaction('READ COMMITTED', async (manager) => {
      const repository = new TypeOrmCommerceReceiptRepository(manager);
      await expect(repository.admit({ receipt: original })).resolves.toStrictEqual({
        kind: 'INSERTED',
        receipt: original,
      });
      await expect(repository.admit({ receipt: retry })).resolves.toStrictEqual({
        kind: 'PENDING_BUSY',
      });
      await complete(repository, original);
    });

    const rows = await readActorKey(observer, original);
    expect(rows).toEqual([
      {
        id: original.id,
        actor_id: original.actorId,
        idempotency_key: original.idempotencyKey,
        operation: original.operation,
        request_fingerprint: original.requestFingerprint,
        state: 'COMPLETED',
        frozen_payload_json: expect.any(String),
        created_at: new Date(createdAt),
        completed_at: new Date(completedAt),
        version: 2,
      },
    ]);
    await observer.transaction('READ COMMITTED', async (manager) => {
      const repository = new TypeOrmCommerceReceiptRepository(manager);
      await expect(repository.admit({ receipt: retry })).resolves.toStrictEqual({
        kind: 'EXACT_REPLAY',
        receipt: completedReceipt(original),
      });
      await expect(
        repository.admit({ receipt: { ...retry, operation: 'RESERVE' } }),
      ).resolves.toStrictEqual({ kind: 'MISMATCH' });
      await expect(
        repository.admit({ receipt: { ...retry, requestFingerprint: 'b'.repeat(64) } }),
      ).resolves.toStrictEqual({ kind: 'MISMATCH' });
      await expect(
        repository.complete({
          receiptId: original.id,
          payload: { ...provision, initialMinorUnits: 0 },
          completedAt: '2026-11-04T12:36:56.789Z',
          expectedVersion: 2,
        }),
      ).resolves.toStrictEqual({ kind: 'VERSION_MISMATCH' });
    });
    await expect(readActorKey(observer, original)).resolves.toStrictEqual(rows);
  });

  it('admits the same key independently under different actors', async () => {
    const first = pendingReceipt();
    const second = {
      ...pendingReceipt(),
      idempotencyKey: first.idempotencyKey,
      requestFingerprint: first.requestFingerprint,
    };
    await commitReceipt(first);
    await commitReceipt(second);
    await observer.transaction('READ COMMITTED', async (manager) => {
      const repository = new TypeOrmCommerceReceiptRepository(manager);
      for (const receipt of [first, second]) {
        await expect(
          repository.admit({ receipt: { ...receipt, id: randomUUID() } }),
        ).resolves.toStrictEqual({ kind: 'EXACT_REPLAY', receipt: completedReceipt(receipt) });
        await expect(readActorKey(observer, receipt)).resolves.toEqual([
          expect.objectContaining({ id: receipt.id, actor_id: receipt.actorId }),
        ]);
      }
    });
  });

  it('uses the supplied mapper and rolls back admission after an injected caller failure', async () => {
    const receipt = pendingReceipt();
    const mapper = new CommerceReceiptPersistenceMapper();
    const mapRow = jest.spyOn(mapper, 'toRow');
    const mapRecord = jest.spyOn(mapper, 'toRecord');
    const injectedFailure = new Error('Injected Commerce caller failure');
    await expect(
      observer.transaction('READ COMMITTED', async (manager) => {
        const repository = new TypeOrmCommerceReceiptRepository(manager, mapper);
        await expect(repository.admit({ receipt })).resolves.toStrictEqual({
          kind: 'INSERTED',
          receipt,
        });
        expect(mapRow).toHaveBeenCalledWith(receipt);
        mapRecord.mockClear();
        await expect(repository.findLocked({ receiptId: receipt.id })).resolves.toStrictEqual(
          receipt,
        );
        expect(mapRecord).toHaveBeenCalledWith(
          expect.objectContaining({ id: receipt.id, state: 'PENDING' }),
        );
        throw injectedFailure;
      }),
    ).rejects.toBe(injectedFailure);
    await withFreshObserver(async (source) => {
      await expect(readActorKey(source, receipt)).resolves.toStrictEqual([]);
    });
  });

  it('rejects an actual outer COMMIT with an admitted PENDING receipt', async () => {
    const receipt = pendingReceipt();
    const runner = observer.createQueryRunner();
    try {
      await runner.startTransaction('READ COMMITTED');
      const repository = new TypeOrmCommerceReceiptRepository(runner.manager);
      await expect(repository.admit({ receipt })).resolves.toStrictEqual({
        kind: 'INSERTED',
        receipt,
      });
      await expect(repository.findLocked({ receiptId: receipt.id })).resolves.toStrictEqual(
        receipt,
      );
      await expect(runner.commitTransaction()).rejects.toMatchObject({ code: '23514' });
      await withFreshObserver(async (source) => {
        await expect(readActorKey(source, receipt)).resolves.toStrictEqual([]);
      });
    } finally {
      await releaseRunner(runner);
    }
  });

  it('uses receipt ID only and holds a pessimistic lock through the supplied manager', async () => {
    const receipt = pendingReceipt();
    await commitReceipt(receipt);
    await observer.transaction('READ COMMITTED', async (manager) => {
      const repository = new TypeOrmCommerceReceiptRepository(manager);
      await expect(repository.findLocked({ receiptId: randomUUID() })).resolves.toBeNull();
      await expect(repository.findLocked({ receiptId: receipt.id })).resolves.toStrictEqual(
        completedReceipt(receipt),
      );
      await expect(
        observer.query(`SELECT id FROM ${receiptTable()} WHERE id = $1 FOR UPDATE NOWAIT`, [
          receipt.id,
        ]),
      ).rejects.toMatchObject({ code: '55P03' });
    });
    await expect(
      observer.query(`SELECT id FROM ${receiptTable()} WHERE id = $1 FOR UPDATE NOWAIT`, [
        receipt.id,
      ]),
    ).resolves.toStrictEqual([{ id: receipt.id }]);
  });

  it('distinguishes missing ID, stale version, and wrong operation payload during completion', async () => {
    const receipt = pendingReceipt();
    await observer.transaction('READ COMMITTED', async (manager) => {
      const repository = new TypeOrmCommerceReceiptRepository(manager);
      const input = {
        receiptId: receipt.id,
        payload: provision,
        expectedVersion: receipt.version,
        completedAt,
      };
      await expect(repository.complete(input)).resolves.toStrictEqual({ kind: 'MISSING' });
      await expect(repository.admit({ receipt })).resolves.toStrictEqual({
        kind: 'INSERTED',
        receipt,
      });
      await expect(repository.complete({ ...input, expectedVersion: 2 })).resolves.toStrictEqual({
        kind: 'VERSION_MISMATCH',
      });
      await expect(
        repository.complete({ ...input, payload: wrongOperationPayload }),
      ).resolves.toStrictEqual({ kind: 'INVARIANT_CORRUPT' });
      await expect(repository.findLocked({ receiptId: receipt.id })).resolves.toStrictEqual(
        receipt,
      );
      await complete(repository, receipt);
    });
  });

  it.each(corruptExamples)(
    'returns mismatch before decoding persisted %s and safely rejects exact replay',
    async (_case, serialized) => {
      const receipt = {
        ...pendingReceipt(),
        idempotencyKey: corruptMarker,
        requestFingerprint: 'a'.repeat(64),
      };
      await commitReceipt(receipt);
      await observer.query(`UPDATE ${receiptTable()} SET frozen_payload_json = $2 WHERE id = $1`, [
        receipt.id,
        serialized,
      ]);

      const corruptedRows = await readActorKey(observer, receipt);
      expect(corruptedRows).toEqual([expect.objectContaining({ frozen_payload_json: serialized })]);
      await observer.transaction('READ COMMITTED', async (manager) => {
        const repository = new TypeOrmCommerceReceiptRepository(manager);
        const retry = { ...receipt, id: randomUUID() };
        await expect(
          repository.admit({ receipt: { ...retry, operation: 'RESERVE' } }),
        ).resolves.toStrictEqual({ kind: 'MISMATCH' });
        await expect(
          repository.admit({ receipt: { ...retry, requestFingerprint: 'b'.repeat(64) } }),
        ).resolves.toStrictEqual({ kind: 'MISMATCH' });
        await expectSafeFailure(
          repository.admit({ receipt: retry }),
          'CommerceReceiptInvariantError',
          corruptMarker,
        );
        await expectSafeFailure(
          repository.findLocked({ receiptId: receipt.id }),
          'CommerceReceiptInvariantError',
          corruptMarker,
        );
        await expect(
          repository.complete({
            receiptId: receipt.id,
            expectedVersion: 2,
            payload: provision,
            completedAt,
          }),
        ).resolves.toStrictEqual({ kind: 'INVARIANT_CORRUPT' });
      });
      await withFreshObserver(async (source) => {
        await expect(readActorKey(source, receipt)).resolves.toStrictEqual(corruptedRows);
      });
    },
  );

  it('reports a receipt ID collision at a different actor/key as a safe persistence failure', async () => {
    const receipt = pendingReceipt();
    await commitReceipt(receipt);
    const colliding = {
      ...pendingReceipt(),
      id: receipt.id,
      idempotencyKey: corruptMarker,
    };
    const existingRows = await readActorKey(observer, receipt);
    await expectSafeFailure(
      observer.transaction('READ COMMITTED', (manager) =>
        new TypeOrmCommerceReceiptRepository(manager).admit({ receipt: colliding }),
      ),
      'CommerceReceiptPersistenceError',
      corruptMarker,
    );
    await expect(readActorKey(observer, receipt)).resolves.toStrictEqual(existingRows);
    await expect(readActorKey(observer, colliding)).resolves.toStrictEqual([]);
  });

  it('requires a live caller transaction rather than writing through an unscoped manager', async () => {
    const receipt = pendingReceipt();
    await expectSafeFailure(
      Promise.resolve().then(() =>
        new TypeOrmCommerceReceiptRepository(observer.manager).admit({ receipt }),
      ),
      'CommerceReceiptPersistenceError',
      corruptMarker,
    );
    await expect(readActorKey(observer, receipt)).resolves.toStrictEqual([]);
  });
});
