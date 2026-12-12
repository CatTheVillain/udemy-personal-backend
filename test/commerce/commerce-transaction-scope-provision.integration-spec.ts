import { randomUUID } from 'node:crypto';

import { ProvisionFundingAccount } from '../../src/modules/commerce/application/services/provision-funding-account';
import { provisionRequestFingerprint } from '../../src/modules/commerce/application/helpers/provision-funding-account.validation';
import { TypeOrmCommerceTransactionAdapter } from '../../src/modules/commerce/infrastructure/persistence/typeorm-commerce-transaction.adapter';
import { CommerceTransactionCommitRejectedError } from '../../src/modules/commerce/infrastructure/persistence/typeorm-commerce-transaction.adapter';
import { TypeOrmCommerceTransactionScopeFactory } from '../../src/modules/commerce/infrastructure/persistence/typeorm-commerce-transaction-scope.factory';
import { FundingAccountPersistenceError } from '../../src/modules/commerce/infrastructure/persistence/repositories/typeorm-funding-account.repository';
import { captureFor, insertIdentity, publishInitialFixture } from '../learning/learning.fixture';
import { FundingLedgerFixture } from './commerce-funding-ledger.fixture';

const now = '2026-12-12T15:00:00.000Z';

describe('Commerce transaction scope and trusted funding provision', () => {
  let database: FundingLedgerFixture;

  beforeAll(async () => {
    database = await FundingLedgerFixture.start();
  });

  afterAll(async () => {
    await database.stop();
  });

  function provisioner(): ProvisionFundingAccount {
    return new ProvisionFundingAccount({
      transactions: new TypeOrmCommerceTransactionAdapter({ dataSource: database.source }),
      clock: { now: () => now },
      ids: { create: randomUUID },
      verifier: { verify: async () => ({ kind: 'VERIFIED' as const }) },
      configuration: { currencyCode: 'USD' },
    });
  }

  it('provisions once, freezes replay, rejects mismatch, and freezes same-account duplicate', async () => {
    const actorId = randomUUID();
    const idempotencyKey = `provision-${randomUUID()}`;
    const service = provisioner();
    const input = {
      actorId,
      currencyCode: 'USD',
      initialMinorUnits: 150,
      idempotencyKey,
      credentialBuffer: new Uint8Array([1, 2, 3]),
    };

    const first = await service.execute(input);
    expect(first).toMatchObject({
      kind: 'PROVISIONED',
      payload: {
        kind: 'PROVISION_SUCCESS',
        currencyCode: 'USD',
        initialMinorUnits: 150,
        createdAt: now,
      },
    });
    if (first.kind !== 'PROVISIONED') throw new Error('Expected provisioned account.');
    await expect(service.execute(input)).resolves.toEqual({
      kind: 'EXACT_REPLAY',
      payload: first.payload,
    });
    await expect(service.execute({ ...input, initialMinorUnits: 151 })).resolves.toEqual({
      kind: 'IDEMPOTENCY_KEY_CONFLICT',
      payload: { kind: 'PROVISION_PROBLEM', status: 409, code: 'idempotency_key_conflict' },
    });
    await expect(
      service.execute({ ...input, idempotencyKey: `provision-${randomUUID()}` }),
    ).resolves.toEqual({
      kind: 'ACCOUNT_ALREADY_EXISTS',
      payload: { kind: 'PROVISION_PROBLEM', status: 409, code: 'account_already_exists' },
    });

    await database.withFreshObserver(async (observer) => {
      await expect(
        observer.query(
          `SELECT initial_minor_units AS initial, available_minor_units AS available,
                  held_minor_units AS held, captured_minor_units AS captured
             FROM ${database.table('commerce_funding_accounts')}
            WHERE actor_id = $1 AND currency_code = 'USD'`,
          [actorId],
        ),
      ).resolves.toEqual([{ initial: 150, available: 150, held: 0, captured: 0 }]);
      await expect(
        observer.query(
          `SELECT state, frozen_payload_json FROM ${database.table('commerce_receipts')}
            WHERE actor_id = $1 ORDER BY created_at, id`,
          [actorId],
        ),
      ).resolves.toHaveLength(2);
    });
  });

  it('RED: rejects a caught PostgreSQL statement failure instead of reporting rolled-back work as success', async () => {
    const accountId = randomUUID();
    const firstActorId = randomUUID();
    const secondActorId = randomUUID();
    const transaction = new TypeOrmCommerceTransactionAdapter({ dataSource: database.source });
    let callbackReturned = false;
    await expect(
      transaction.run({
        execute: async (scope) => {
          const create = (actorId: string, currencyCode: string) =>
            scope.fundingAccounts.create({
              account: {
                id: accountId,
                actorId,
                currencyCode,
                initialMinorUnits: 1,
                availableMinorUnits: 1,
                heldMinorUnits: 0,
                capturedMinorUnits: 0,
                createdAt: now,
                updatedAt: now,
                version: 0,
              },
            });
          await expect(create(firstActorId, 'USD')).resolves.toMatchObject({ kind: 'CREATED' });
          let statementFailure: unknown;
          try {
            await create(secondActorId, 'EUR');
          } catch (error: unknown) {
            statementFailure = error;
          }
          expect(statementFailure).toBeInstanceOf(FundingAccountPersistenceError);
          callbackReturned = true;
          return 'caught-statement-failure';
        },
      }),
    ).rejects.toMatchObject({
      name: CommerceTransactionCommitRejectedError.name,
      message: 'Commerce transaction cannot commit.',
    });
    expect(callbackReturned).toBe(true);
    await database.withFreshObserver(async (observer) => {
      await expect(
        observer.query(
          `SELECT id FROM ${database.table('commerce_funding_accounts')} WHERE id = $1`,
          [accountId],
        ),
      ).resolves.toEqual([]);
    });
  });

  it('binds all Commerce, Catalog and Learning ports to one caller M and rolls every effect back', async () => {
    expect(() =>
      TypeOrmCommerceTransactionScopeFactory.withManager(database.source.manager),
    ).toThrow('Commerce transaction scope requires an active caller transaction.');
    const course = await publishInitialFixture(database.source, []);
    const capture = captureFor(
      await insertIdentity(database.source.manager, database.schemaName),
      course,
    );
    const accountId = randomUUID();
    const rollback = new Error('Injected transaction rollback');

    await expect(
      database.source.transaction('READ COMMITTED', async (manager) => {
        expect(manager.queryRunner?.isTransactionActive).toBe(true);
        const runner = manager.queryRunner;
        if (runner === undefined) throw new Error('Expected active Commerce caller runner.');
        const trace = jest.spyOn(runner, 'query');
        const scope = TypeOrmCommerceTransactionScopeFactory.withManager(manager);
        expect(Object.keys(scope).sort()).toEqual([
          'attemptReservations',
          'cartItems',
          'carts',
          'catalogCommerce',
          'deliveries',
          'fundingAccounts',
          'historicalOrderSnapshots',
          'learningGrants',
          'orderItems',
          'orders',
          'outbox',
          'receipts',
          'settlementAttempts',
        ]);
        await expect(
          scope.catalogCommerce.lockPurchasableSnapshots({
            actorId: capture.learnerId,
            courseIds: [course.id],
          }),
        ).resolves.toMatchObject({
          kind: 'SUCCESS',
          snapshots: [
            expect.objectContaining({ courseId: course.id, courseRevisionId: course.revisionId }),
          ],
        });
        await expect(
          scope.historicalOrderSnapshots.lockImmutableOrderSnapshots({
            orderItems: [{ courseId: course.id, courseRevisionId: course.revisionId }],
          }),
        ).resolves.toEqual({
          kind: 'LOCKED',
          snapshots: [{ courseId: course.id, courseRevisionId: course.revisionId }],
        });
        await expect(scope.learningGrants.grantCapturedAcquisition(capture)).resolves.toEqual({
          enrollmentId: expect.any(String),
          outcome: 'CREATED',
        });
        await expect(
          scope.fundingAccounts.create({
            account: {
              id: accountId,
              actorId: capture.learnerId,
              currencyCode: 'USD',
              initialMinorUnits: 40,
              availableMinorUnits: 40,
              heldMinorUnits: 0,
              capturedMinorUnits: 0,
              createdAt: now,
              updatedAt: now,
              version: 0,
            },
          }),
        ).resolves.toMatchObject({ kind: 'CREATED' });
        expect(
          trace.mock.calls.some(([sql]) =>
            /\b(start transaction|savepoint|commit)\b/iu.test(String(sql)),
          ),
        ).toBe(false);
        throw rollback;
      }),
    ).rejects.toBe(rollback);

    await database.withFreshObserver(async (observer) => {
      await expect(
        observer.query(
          `SELECT id FROM ${database.table('commerce_funding_accounts')} WHERE id = $1`,
          [accountId],
        ),
      ).resolves.toEqual([]);
      await expect(
        observer.query(
          `SELECT acquisition_id FROM "${database.schemaName}".learning_enrollments WHERE acquisition_id = $1`,
          [capture.acquisitionId],
        ),
      ).resolves.toEqual([]);
    });
  });

  it('keeps each Catalog port lock on its distinct caller M until rollback', async () => {
    const purchasable = await publishInitialFixture(database.source, []);
    const historical = await publishInitialFixture(database.source, []);
    const observer = database.source.createQueryRunner();
    const currentOwner = database.source.createQueryRunner();
    const historicalOwner = database.source.createQueryRunner();
    await observer.connect();
    await currentOwner.connect();
    await historicalOwner.connect();
    try {
      await currentOwner.startTransaction('READ COMMITTED');
      const currentScope = TypeOrmCommerceTransactionScopeFactory.withManager(currentOwner.manager);
      await expect(
        currentScope.catalogCommerce.lockPurchasableSnapshots({
          actorId: randomUUID(),
          courseIds: [purchasable.id],
        }),
      ).resolves.toMatchObject({ kind: 'SUCCESS' });
      await expect(
        observer.query(
          `SELECT id FROM "${database.schemaName}".catalog_courses WHERE id = $1 FOR UPDATE NOWAIT`,
          [purchasable.id],
        ),
      ).rejects.toMatchObject({ code: '55P03' });
      await currentOwner.rollbackTransaction();
      await expect(
        observer.query(
          `SELECT id FROM "${database.schemaName}".catalog_courses WHERE id = $1 FOR UPDATE NOWAIT`,
          [purchasable.id],
        ),
      ).resolves.toEqual([{ id: purchasable.id }]);

      await historicalOwner.startTransaction('READ COMMITTED');
      const historicalScope = TypeOrmCommerceTransactionScopeFactory.withManager(
        historicalOwner.manager,
      );
      await expect(
        historicalScope.historicalOrderSnapshots.lockImmutableOrderSnapshots({
          orderItems: [{ courseId: historical.id, courseRevisionId: historical.revisionId }],
        }),
      ).resolves.toMatchObject({ kind: 'LOCKED' });
      await expect(
        observer.query(
          `SELECT id FROM "${database.schemaName}".catalog_course_revisions
            WHERE id = $1 FOR UPDATE NOWAIT`,
          [historical.revisionId],
        ),
      ).rejects.toMatchObject({ code: '55P03' });
      await historicalOwner.rollbackTransaction();
      await expect(
        observer.query(
          `SELECT id FROM "${database.schemaName}".catalog_course_revisions
            WHERE id = $1 FOR UPDATE NOWAIT`,
          [historical.revisionId],
        ),
      ).resolves.toEqual([{ id: historical.revisionId }]);
    } finally {
      if (currentOwner.isTransactionActive) await currentOwner.rollbackTransaction();
      if (historicalOwner.isTransactionActive) await historicalOwner.rollbackTransaction();
      await currentOwner.release();
      await historicalOwner.release();
      await observer.release();
    }
  });

  it('keeps same-transaction receipt busy distinct from replay and preserves Learning ALREADY_REVOKED', async () => {
    const actorId = randomUUID();
    const idempotencyKey = `busy-${randomUUID()}`;
    const receipt = {
      id: randomUUID(),
      actorId,
      idempotencyKey,
      operation: 'PROVISION' as const,
      requestFingerprint: 'a'.repeat(64),
      state: 'PENDING' as const,
      frozenPayload: null,
      createdAt: now,
      completedAt: null,
      version: 0,
    };
    await database.source.transaction('READ COMMITTED', async (manager) => {
      const scope = TypeOrmCommerceTransactionScopeFactory.withManager(manager);
      await expect(scope.receipts.admit({ receipt })).resolves.toMatchObject({ kind: 'INSERTED' });
      await expect(
        scope.receipts.admit({ receipt: { ...receipt, id: randomUUID() } }),
      ).resolves.toEqual({ kind: 'PENDING_BUSY' });
      await expect(
        scope.receipts.complete({
          receiptId: receipt.id,
          expectedVersion: 0,
          completedAt: now,
          payload: {
            kind: 'PROVISION_PROBLEM',
            status: 409,
            code: 'account_already_exists',
          },
        }),
      ).resolves.toMatchObject({ kind: 'COMPLETED' });
    });

    const course = await publishInitialFixture(database.source, []);
    const capture = captureFor(
      await insertIdentity(database.source.manager, database.schemaName),
      course,
    );
    const first = await database.source.transaction((manager) =>
      TypeOrmCommerceTransactionScopeFactory.withManager(
        manager,
      ).learningGrants.grantCapturedAcquisition(capture),
    );
    await database.source.query(
      `UPDATE "${database.schemaName}".learning_enrollments
          SET status = 'REVOKED', revoked_at = $2,
              revocation_source_order_id = $3, revocation_source_event_id = $4
        WHERE enrollment_id = $1`,
      [first.enrollmentId, now, capture.capturedOrderId, randomUUID()],
    );
    await expect(
      database.source.transaction((manager) =>
        TypeOrmCommerceTransactionScopeFactory.withManager(
          manager,
        ).learningGrants.grantCapturedAcquisition(capture),
      ),
    ).resolves.toEqual({ enrollmentId: first.enrollmentId, outcome: 'ALREADY_REVOKED' });
    await database.withFreshObserver(async (observer) => {
      await expect(
        observer.query(
          `SELECT state FROM ${database.table('commerce_receipts')}
            WHERE actor_id = $1 AND idempotency_key = $2`,
          [actorId, idempotencyKey],
        ),
      ).resolves.toEqual([{ state: 'COMPLETED' }]);
    });
  });

  it('returns provision busy through a joined real caller M without durable side effects', async () => {
    const actorId = randomUUID();
    const idempotencyKey = `joined-busy-${randomUUID()}`;
    const receiptId = randomUUID();
    const input = {
      actorId,
      currencyCode: 'USD',
      initialMinorUnits: 12,
      idempotencyKey,
      credentialBuffer: new Uint8Array([9]),
    };
    const rollback = new Error('Rollback joined busy receipt.');
    await expect(
      database.source.transaction('READ COMMITTED', async (manager) => {
        const scope = TypeOrmCommerceTransactionScopeFactory.withManager(manager);
        await expect(
          scope.receipts.admit({
            receipt: {
              id: receiptId,
              actorId,
              idempotencyKey,
              operation: 'PROVISION',
              requestFingerprint: provisionRequestFingerprint(input),
              state: 'PENDING',
              frozenPayload: null,
              createdAt: now,
              completedAt: null,
              version: 0,
            },
          }),
        ).resolves.toMatchObject({ kind: 'INSERTED' });
        const service = new ProvisionFundingAccount({
          transactions: { run: (work) => work.execute(scope) },
          clock: { now: () => now },
          ids: { create: () => receiptId },
          verifier: { verify: async () => ({ kind: 'VERIFIED' as const }) },
          configuration: { currencyCode: 'USD' },
        });
        await expect(service.execute(input)).resolves.toEqual({
          kind: 'IDEMPOTENCY_KEY_BUSY',
          payload: { kind: 'PROVISION_PROBLEM', status: 409, code: 'idempotency_key_busy' },
        });
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    await database.withFreshObserver(async (observer) => {
      await expect(
        observer.query(
          `SELECT id FROM ${database.table('commerce_funding_accounts')} WHERE actor_id = $1`,
          [actorId],
        ),
      ).resolves.toEqual([]);
      await expect(
        observer.query(
          `SELECT state FROM ${database.table('commerce_receipts')}
            WHERE actor_id = $1 AND idempotency_key = $2`,
          [actorId, idempotencyKey],
        ),
      ).resolves.toEqual([]);
    });
  });

  it('commits Commerce provision and Learning grant from one caller M', async () => {
    const course = await publishInitialFixture(database.source, []);
    const capture = captureFor(
      await insertIdentity(database.source.manager, database.schemaName),
      course,
    );
    const actorId = randomUUID();
    const accountId = randomUUID();
    const receiptId = randomUUID();
    let enrollmentId = '';
    await database.source.transaction('READ COMMITTED', async (manager) => {
      const scope = TypeOrmCommerceTransactionScopeFactory.withManager(manager);
      await expect(scope.learningGrants.grantCapturedAcquisition(capture)).resolves.toMatchObject({
        outcome: 'CREATED',
      });
      const grant = await scope.learningGrants.grantCapturedAcquisition(capture);
      enrollmentId = grant.enrollmentId;
      const receipt = {
        id: receiptId,
        actorId,
        idempotencyKey: `commit-${randomUUID()}`,
        operation: 'PROVISION' as const,
        requestFingerprint: 'b'.repeat(64),
        state: 'PENDING' as const,
        frozenPayload: null,
        createdAt: now,
        completedAt: null,
        version: 0,
      };
      await scope.receipts.admit({ receipt });
      await scope.fundingAccounts.create({
        account: {
          id: accountId,
          actorId,
          currencyCode: 'USD',
          initialMinorUnits: 31,
          availableMinorUnits: 31,
          heldMinorUnits: 0,
          capturedMinorUnits: 0,
          createdAt: now,
          updatedAt: now,
          version: 0,
        },
      });
      await scope.receipts.complete({
        receiptId,
        expectedVersion: 0,
        completedAt: now,
        payload: {
          kind: 'PROVISION_SUCCESS',
          status: 201,
          code: 'provisioned',
          accountId,
          currencyCode: 'USD',
          initialMinorUnits: 31,
          createdAt: now,
        },
      });
    });
    await database.withFreshObserver(async (observer) => {
      await expect(
        observer.query(
          `SELECT id FROM ${database.table('commerce_funding_accounts')} WHERE id = $1`,
          [accountId],
        ),
      ).resolves.toEqual([{ id: accountId }]);
      await expect(
        observer.query(`SELECT state FROM ${database.table('commerce_receipts')} WHERE id = $1`, [
          receiptId,
        ]),
      ).resolves.toEqual([{ state: 'COMPLETED' }]);
      await expect(
        observer.query(
          `SELECT enrollment_id FROM "${database.schemaName}".learning_enrollments WHERE enrollment_id = $1`,
          [enrollmentId],
        ),
      ).resolves.toEqual([{ enrollment_id: enrollmentId }]);
    });
  });

  it('serializes two provisioner connections at the receipt and replays one completed outcome', async () => {
    const actorId = randomUUID();
    const input = {
      actorId,
      currencyCode: 'USD',
      initialMinorUnits: 73,
      idempotencyKey: `race-${randomUUID()}`,
      credentialBuffer: new Uint8Array([4]),
    };
    const ids = [randomUUID(), randomUUID()];
    const firstRunner = database.source.createQueryRunner();
    await firstRunner.connect();
    await firstRunner.startTransaction('READ COMMITTED');
    const firstScope = TypeOrmCommerceTransactionScopeFactory.withManager(firstRunner.manager);
    const firstService = new ProvisionFundingAccount({
      transactions: { run: (work) => work.execute(firstScope) },
      clock: { now: () => now },
      ids: { create: () => ids.shift() ?? randomUUID() },
      verifier: { verify: async () => ({ kind: 'VERIFIED' as const }) },
      configuration: { currencyCode: 'USD' },
    });
    let contender: Promise<unknown> | undefined;
    try {
      await expect(firstService.execute(input)).resolves.toMatchObject({ kind: 'PROVISIONED' });
      contender = provisioner().execute(input);
      void contender.catch(() => undefined);
      const pids = (await firstRunner.query('SELECT pg_backend_pid() AS pid')) as readonly {
        readonly pid: number;
      }[];
      const winnerPid = pids[0]?.pid;
      if (winnerPid === undefined) throw new Error('Expected provisioner winner backend pid.');
      const deadline = Date.now() + 5_000;
      let blocked = false;
      while (!blocked && Date.now() < deadline) {
        const rows = await database.source.query<{ readonly blocked: boolean }[]>(
          `SELECT $1::integer = ANY(pg_blocking_pids(pid)) AS blocked
             FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
          [winnerPid],
        );
        blocked = rows.some((row) => row.blocked);
        if (!blocked) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(blocked).toBe(true);
      await firstRunner.commitTransaction();
      await expect(contender).resolves.toMatchObject({ kind: 'EXACT_REPLAY' });
    } finally {
      if (firstRunner.isTransactionActive) await firstRunner.rollbackTransaction();
      await firstRunner.release();
      await contender?.catch(() => undefined);
    }
    await database.withFreshObserver(async (observer) => {
      await expect(
        observer.query(
          `SELECT count(*)::integer AS count FROM ${database.table('commerce_funding_accounts')} WHERE actor_id = $1`,
          [actorId],
        ),
      ).resolves.toEqual([{ count: 1 }]);
      await expect(
        observer.query(
          `SELECT count(*)::integer AS count FROM ${database.table('commerce_receipts')} WHERE actor_id = $1 AND idempotency_key = $2`,
          [actorId, input.idempotencyKey],
        ),
      ).resolves.toEqual([{ count: 1 }]);
    });
  });

  it('rejects the trusted provisioning credential and incompatible configuration without writes', async () => {
    const actorId = randomUUID();
    const idempotencyKey = `denied-${randomUUID()}`;
    const credentialBuffer = new Uint8Array([7, 8, 9]);
    const verify = jest.fn(async () => ({ kind: 'REJECTED' as const }));
    const input = {
      actorId,
      currencyCode: 'USD',
      initialMinorUnits: 22,
      idempotencyKey,
      credentialBuffer,
    };
    const denied = new ProvisionFundingAccount({
      transactions: new TypeOrmCommerceTransactionAdapter({ dataSource: database.source }),
      clock: { now: () => now },
      ids: { create: randomUUID },
      verifier: { verify },
      configuration: { currencyCode: 'USD' },
    });
    await expect(denied.execute(input)).resolves.toEqual({ kind: 'UNAUTHORIZED' });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledWith({
      purpose: 'commerce-provision',
      credentialBuffer,
    });

    const mismatched = new ProvisionFundingAccount({
      transactions: new TypeOrmCommerceTransactionAdapter({ dataSource: database.source }),
      clock: { now: () => now },
      ids: { create: randomUUID },
      verifier: { verify },
      configuration: { currencyCode: 'EUR' },
    });
    await expect(mismatched.execute(input)).resolves.toEqual({ kind: 'INVALID_INPUT' });
    expect(verify).toHaveBeenCalledTimes(1);

    await database.withFreshObserver(async (observer) => {
      await expect(
        observer.query(
          `SELECT count(*)::integer AS count FROM ${database.table('commerce_funding_accounts')}
            WHERE actor_id = $1`,
          [actorId],
        ),
      ).resolves.toEqual([{ count: 0 }]);
      await expect(
        observer.query(
          `SELECT count(*)::integer AS count FROM ${database.table('commerce_receipts')}
            WHERE actor_id = $1 AND idempotency_key = $2`,
          [actorId, idempotencyKey],
        ),
      ).resolves.toEqual([{ count: 0 }]);
    });
  });
});
