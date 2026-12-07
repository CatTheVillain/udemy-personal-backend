import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { DataSource, type EntityManager, type QueryRunner } from 'typeorm';

import type { CommerceOutboxEvent } from '../../src/modules/commerce/domain/commerce-outbox-event.types';
import { CommerceOutboxEventPersistenceMapper } from '../../src/modules/commerce/infrastructure/persistence/mappers/commerce-outbox-event.persistence-mapper';
import { SyntheticNotificationDeliveryPersistenceMapper } from '../../src/modules/commerce/infrastructure/persistence/mappers/synthetic-notification-delivery.persistence-mapper';
import { TypeOrmCommerceOutboxEventRepository } from '../../src/modules/commerce/infrastructure/persistence/repositories/typeorm-commerce-outbox-event.repository';
import { TypeOrmSyntheticNotificationDeliveryRepository } from '../../src/modules/commerce/infrastructure/persistence/repositories/typeorm-synthetic-notification-delivery.repository';
import {
  createIdentityDataSource,
  createIdentityDatabaseOptions,
} from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import { allocateLoopbackPort, backendPid } from '../fixtures/catalog-publication-lock.fixture';
import {
  accountSeed,
  FundingLedgerFixture,
  purchaseGraph,
} from './commerce-funding-ledger.fixture';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';

interface PersistedOrder {
  readonly actorId: string;
  readonly orderId: string;
}

describe('Commerce outbox storage on migrated PostgreSQL', () => {
  let database: FundingLedgerFixture;

  beforeAll(async () => {
    database = await FundingLedgerFixture.start();
  });

  afterAll(async () => {
    await database?.stop();
  });

  async function createOrder(): Promise<PersistedOrder> {
    const account = accountSeed(20);
    await database.insertAccount(database.source.manager, account);
    const cartId = await database.seedCart(account.actorId);
    const order = purchaseGraph(account, cartId, 20);
    await database.source.transaction(async (manager) => {
      await database.insertOrderAndAttempt(manager, order);
    });
    return { actorId: account.actorId, orderId: order.orderId };
  }

  function event(order: PersistedOrder, now = '2026-12-07T14:00:00.000Z'): CommerceOutboxEvent {
    const id = randomUUID();
    return {
      id,
      orderId: order.orderId,
      dedupeKey: id,
      payloadVersion: 1,
      payload: {
        schemaVersion: 1,
        eventId: id,
        orderId: order.orderId,
        actorId: order.actorId,
        currencyCode: 'USD',
        totalMinorUnits: 20,
        capturedAt: now,
      },
      state: 'PENDING',
      ownerToken: null,
      leaseExpiresAt: null,
      attemptCount: 0,
      nextAttemptAt: now,
      deliveredAt: null,
      permanentFailureCode: null,
      lastFailureCode: null,
      createdAt: now,
      updatedAt: now,
      version: 1,
    };
  }

  async function databaseTimeline(
    leadMilliseconds = 0,
  ): Promise<(offsetMilliseconds: number) => string> {
    const [clock] = await database.source.query<{ readonly now: Date }[]>(
      'SELECT clock_timestamp() AS now',
    );
    if (clock === undefined) throw new Error('Expected a PostgreSQL clock sample.');
    const origin = new Date(clock.now).getTime() + leadMilliseconds;
    return (offsetMilliseconds: number): string =>
      new Date(origin + offsetMilliseconds).toISOString();
  }

  function outbox(manager: EntityManager): TypeOrmCommerceOutboxEventRepository {
    return new TypeOrmCommerceOutboxEventRepository(
      manager,
      new CommerceOutboxEventPersistenceMapper(),
    );
  }

  function deliveries(manager: EntityManager): TypeOrmSyntheticNotificationDeliveryRepository {
    return new TypeOrmSyntheticNotificationDeliveryRepository(
      manager,
      new SyntheticNotificationDeliveryPersistenceMapper(),
    );
  }

  it('requires a migrated outbox table after an existing Commerce control succeeds', async () => {
    const order = await createOrder();

    await expect(
      database.source.query(
        `SELECT id FROM "${database.schemaName}".commerce_orders WHERE id = $1`,
        [order.orderId],
      ),
    ).resolves.toStrictEqual([{ id: order.orderId }]);

    const eventId = randomUUID();
    await expect(
      database.source.query(
        `INSERT INTO "${database.schemaName}".commerce_outbox_events
          (id, order_id, dedupe_key, payload_version, payload_json, state, owner_token,
           lease_expires_at, attempt_count, next_attempt_at, delivered_at,
           permanent_failure_code, last_failure_code, created_at, updated_at, version)
         VALUES ($1, $2, $3, 1, $4, 'PENDING', NULL, NULL, 0, $5, NULL, NULL, NULL, $5, $5, 1)
         RETURNING id`,
        [
          eventId,
          order.orderId,
          eventId,
          JSON.stringify({
            schemaVersion: 1,
            eventId,
            orderId: order.orderId,
            actorId: order.actorId,
            currencyCode: 'USD',
            totalMinorUnits: 20,
            capturedAt: '2026-12-07T14:00:00.000Z',
          }),
          '2026-12-07T14:00:00.000Z',
        ],
      ),
    ).resolves.toStrictEqual([{ id: eventId }]);
    await database.source.query(
      `DELETE FROM "${database.schemaName}".commerce_outbox_events WHERE id = $1`,
      [eventId],
    );
    await expect(
      database.source.query(
        `SELECT id FROM "${database.schemaName}".commerce_outbox_events WHERE id = $1`,
        [eventId],
      ),
    ).resolves.toStrictEqual([]);
  });

  it('persists, claims, fences and completes an event through transaction-bound repositories', async () => {
    const timeline = await databaseTimeline(300_000);
    const record = {
      ...event(await createOrder(), timeline(-1_000)),
      nextAttemptAt: timeline(0),
    };
    const ownerToken = randomUUID();
    await database.source.transaction(async (manager) => {
      const repository = outbox(manager);
      await expect(repository.insert({ event: record })).resolves.toStrictEqual({
        kind: 'INSERTED',
        event: record,
      });
      await expect(repository.insert({ event: record })).resolves.toStrictEqual({
        kind: 'DUPLICATE',
      });
    });

    const claimed = await database.source.transaction(async (manager) =>
      outbox(manager).claimDue({
        now: timeline(0),
        leaseUntil: timeline(60_000),
        ownerToken,
        limit: 1,
      }),
    );
    expect(claimed.events).toHaveLength(1);
    const claimedEvent = claimed.events[0];
    if (claimedEvent === undefined) throw new Error('Expected one claimed Commerce outbox event.');
    expect(claimedEvent).toEqual(
      expect.objectContaining({
        id: record.id,
        state: 'LEASED',
        ownerToken,
        leaseExpiresAt: timeline(60_000),
        version: 2,
      }),
    );

    await database.source.transaction(async (manager) => {
      const repository = outbox(manager);
      await expect(
        repository.markDelivered({
          eventId: record.id,
          ownerToken: randomUUID(),
          expectedVersion: claimedEvent.version,
          deliveredAt: timeline(30_000),
        }),
      ).resolves.toStrictEqual({ kind: 'OWNER_TOKEN_MISMATCH' });
      await expect(
        repository.markDelivered({
          eventId: record.id,
          ownerToken,
          expectedVersion: claimedEvent.version,
          deliveredAt: timeline(60_000),
        }),
      ).resolves.toStrictEqual({ kind: 'LEASE_EXPIRED' });
      await expect(
        repository.markDelivered({
          eventId: record.id,
          ownerToken,
          expectedVersion: 1,
          deliveredAt: timeline(30_000),
        }),
      ).resolves.toStrictEqual({ kind: 'VERSION_MISMATCH' });
      await expect(
        repository.markDelivered({
          eventId: record.id,
          ownerToken: ownerToken.toUpperCase(),
          expectedVersion: claimedEvent.version,
          deliveredAt: timeline(30_000),
        }),
      ).resolves.toEqual({
        kind: 'UPDATED',
        event: expect.objectContaining({
          state: 'DELIVERED',
          ownerToken: null,
          leaseExpiresAt: null,
          deliveredAt: timeline(30_000),
          version: 3,
        }),
      });
      await expect(
        repository.markDelivered({
          eventId: record.id,
          ownerToken,
          expectedVersion: 3,
          deliveredAt: timeline(31_000),
        }),
      ).resolves.toStrictEqual({ kind: 'INVALID_STATE' });
    });
  });

  it('records synthetic delivery once and rejects a digest conflict', async () => {
    const record = event(await createOrder());
    await database.source.transaction(async (manager) => {
      await outbox(manager).insert({ event: record });
    });
    const delivery = {
      id: randomUUID(),
      outboxEventId: record.id,
      dedupeKey: record.id,
      payloadDigest: 'opaque-digest-1',
      deliveredAt: '2026-12-07T14:00:00.000Z',
    };
    await database.source.transaction(async (manager) => {
      const repository = deliveries(manager);
      await expect(repository.recordOnce({ delivery })).resolves.toStrictEqual({
        kind: 'RECORDED',
      });
      await expect(
        repository.recordOnce({
          delivery: {
            ...delivery,
            id: randomUUID(),
            outboxEventId: delivery.outboxEventId.toUpperCase(),
            dedupeKey: delivery.dedupeKey.toUpperCase(),
          },
        }),
      ).resolves.toStrictEqual({ kind: 'DUPLICATE' });
      await expect(
        repository.recordOnce({
          delivery: { ...delivery, id: randomUUID(), payloadDigest: 'other' },
        }),
      ).rejects.toThrow('Commerce persistence failed.');
    });
    await database.source.transaction(async (manager) => {
      await manager.query(
        `DELETE FROM "${database.schemaName}".synthetic_notification_deliveries WHERE outbox_event_id = $1`,
        [record.id],
      );
      await manager.query(
        `DELETE FROM "${database.schemaName}".commerce_outbox_events WHERE id = $1`,
        [record.id],
      );
    });
  });

  it('increments failure attempts and releases expired leases without changing attempt history', async () => {
    const ownerToken = randomUUID();
    const timeline = await databaseTimeline(300_000);
    const failed = event(await createOrder(), timeline(-1_000));
    const expired = event(await createOrder(), timeline(-1_000));
    await database.source.transaction(async (manager) => {
      const repository = outbox(manager);
      await repository.insert({ event: failed });
      await repository.insert({ event: expired });
    });

    const initialClaim = await database.source.transaction(async (manager) =>
      outbox(manager).claimDue({
        now: timeline(0),
        leaseUntil: timeline(60_000),
        ownerToken,
        limit: 2,
      }),
    );
    const failedClaim = initialClaim.events.find((candidate) => candidate.id === failed.id);
    if (failedClaim === undefined) throw new Error('Expected the failed event to be claimed.');

    await database.source.transaction(async (manager) => {
      await expect(
        outbox(manager).markFailure({
          eventId: failed.id,
          ownerToken,
          expectedVersion: failedClaim.version,
          failedAt: timeline(30_000),
          nextAttemptAt: timeline(31_000),
          terminalFailureCode: null,
          lastFailureCode: 'SYNTHETIC_FAILURE',
        }),
      ).resolves.toEqual({
        kind: 'UPDATED',
        event: expect.objectContaining({
          state: 'PENDING',
          attemptCount: 1,
          ownerToken: null,
          leaseExpiresAt: null,
          permanentFailureCode: null,
          lastFailureCode: 'SYNTHETIC_FAILURE',
        }),
      });
    });

    const secondClaim = await database.source.transaction(async (manager) =>
      outbox(manager).claimDue({
        now: timeline(31_000),
        leaseUntil: timeline(91_000),
        ownerToken,
        limit: 1,
      }),
    );
    const secondAttempt = secondClaim.events[0];
    if (secondAttempt === undefined) throw new Error('Expected the second attempt claim.');
    await database.source.transaction(async (manager) => {
      await outbox(manager).markFailure({
        eventId: failed.id,
        ownerToken,
        expectedVersion: secondAttempt.version,
        failedAt: timeline(32_000),
        nextAttemptAt: timeline(42_000),
        terminalFailureCode: null,
        lastFailureCode: 'SYNTHETIC_FAILURE',
      });
    });
    const thirdClaim = await database.source.transaction(async (manager) =>
      outbox(manager).claimDue({
        now: timeline(42_000),
        leaseUntil: timeline(102_000),
        ownerToken,
        limit: 1,
      }),
    );
    const thirdAttempt = thirdClaim.events[0];
    if (thirdAttempt === undefined) throw new Error('Expected the third attempt claim.');
    await database.source.transaction(async (manager) => {
      await expect(
        outbox(manager).markFailure({
          eventId: failed.id,
          ownerToken,
          expectedVersion: thirdAttempt.version,
          failedAt: timeline(43_000),
          nextAttemptAt: timeline(53_000),
          terminalFailureCode: null,
          lastFailureCode: 'SYNTHETIC_FAILURE',
        }),
      ).resolves.toEqual({
        kind: 'UPDATED',
        event: expect.objectContaining({ state: 'TERMINAL_FAILED', attemptCount: 3 }),
      });
    });

    await database.source.transaction(async (manager) => {
      await expect(
        outbox(manager).recoverExpiredLeases({
          now: timeline(60_000),
          limit: 1,
        }),
      ).resolves.toStrictEqual({ eventIds: [expired.id] });
    });
    await expect(
      database.source.query(
        `SELECT state, attempt_count AS "attemptCount", owner_token AS "ownerToken",
                lease_expires_at AS "leaseExpiresAt"
         FROM "${database.schemaName}".commerce_outbox_events WHERE id = $1`,
        [expired.id],
      ),
    ).resolves.toStrictEqual([
      { state: 'PENDING', attemptCount: 0, ownerToken: null, leaseExpiresAt: null },
    ]);
  });

  it('terminalizes a permanent first failure and excludes it from later due claims', async () => {
    const timeline = await databaseTimeline(300_000);
    const record = {
      ...event(await createOrder(), timeline(-1_000)),
      nextAttemptAt: timeline(0),
    };
    const ownerToken = randomUUID();
    await database.source.transaction(async (manager) => {
      await expect(outbox(manager).insert({ event: record })).resolves.toMatchObject({
        kind: 'INSERTED',
      });
    });
    const claimed = await database.source.transaction(async (manager) =>
      outbox(manager).claimDue({
        now: timeline(0),
        leaseUntil: timeline(60_000),
        ownerToken,
        limit: 100,
      }),
    );
    const attempt = claimed.events.find((candidate) => candidate.id === record.id);
    if (attempt === undefined)
      throw new Error('Expected the permanent-failure event to be claimed.');
    await database.source.transaction(async (manager) => {
      await expect(
        outbox(manager).markFailure({
          eventId: record.id,
          ownerToken,
          expectedVersion: attempt.version,
          failedAt: timeline(30_000),
          nextAttemptAt: timeline(90_000),
          terminalFailureCode: 'SYNTHETIC_PERMANENT',
          lastFailureCode: 'SYNTHETIC_PERMANENT',
        }),
      ).resolves.toEqual({
        kind: 'UPDATED',
        event: expect.objectContaining({
          state: 'TERMINAL_FAILED',
          attemptCount: 1,
          ownerToken: null,
          leaseExpiresAt: null,
          permanentFailureCode: 'SYNTHETIC_PERMANENT',
          lastFailureCode: 'SYNTHETIC_PERMANENT',
        }),
      });
    });
    const later = await database.source.transaction(async (manager) =>
      outbox(manager).claimDue({
        now: timeline(120_000),
        leaseUntil: timeline(180_000),
        ownerToken: randomUUID(),
        limit: 100,
      }),
    );
    expect(later.events.map((candidate) => candidate.id)).not.toContain(record.id);
    await expect(
      database.source.query(
        `SELECT state, attempt_count AS "attemptCount", owner_token AS "ownerToken",
                lease_expires_at AS "leaseExpiresAt", permanent_failure_code AS "permanentFailureCode",
                last_failure_code AS "lastFailureCode"
         FROM "${database.schemaName}".commerce_outbox_events WHERE id = $1`,
        [record.id],
      ),
    ).resolves.toStrictEqual([
      {
        state: 'TERMINAL_FAILED',
        attemptCount: 1,
        ownerToken: null,
        leaseExpiresAt: null,
        permanentFailureCode: 'SYNTHETIC_PERMANENT',
        lastFailureCode: 'SYNTHETIC_PERMANENT',
      },
    ]);
  });

  it('rolls back an inserted outbox event when a later transaction stage fails', async () => {
    const record = event(await createOrder());
    await expect(
      database.source.transaction(async (manager) => {
        await expect(outbox(manager).insert({ event: record })).resolves.toEqual({
          kind: 'INSERTED',
          event: record,
        });
        await expect(
          deliveries(manager).recordOnce({
            delivery: {
              id: randomUUID(),
              outboxEventId: record.id,
              dedupeKey: record.id,
              payloadDigest: 'rollback-digest',
              deliveredAt: '2026-12-07T14:00:00.000Z',
            },
          }),
        ).resolves.toStrictEqual({ kind: 'RECORDED' });
        throw new Error('Injected Commerce transaction failure.');
      }),
    ).rejects.toThrow('Injected Commerce transaction failure.');
    await expect(
      database.source.query(
        `SELECT id FROM "${database.schemaName}".commerce_outbox_events WHERE id = $1`,
        [record.id],
      ),
    ).resolves.toStrictEqual([]);
    await expect(
      database.source.query(
        `SELECT outbox_event_id FROM "${database.schemaName}".synthetic_notification_deliveries
         WHERE outbox_event_id = $1`,
        [record.id],
      ),
    ).resolves.toStrictEqual([]);
  });

  it('enforces the order foreign key and leaves a rejected outbox event absent', async () => {
    const record = event(await createOrder());
    const absentOrderId = randomUUID();
    const invalid = {
      ...record,
      orderId: absentOrderId,
      payload: { ...record.payload, orderId: absentOrderId },
    };
    await expect(
      database.source.transaction(async (manager) => outbox(manager).insert({ event: invalid })),
    ).rejects.toThrow('Commerce persistence failed.');
    await expect(
      database.source.query(
        `SELECT id FROM "${database.schemaName}".commerce_outbox_events WHERE id = $1`,
        [invalid.id],
      ),
    ).resolves.toStrictEqual([]);
  });

  it('rejects a pending event whose exhausted attempt count is not terminal', async () => {
    const record = event(await createOrder());
    await expect(
      database.source.query(
        `INSERT INTO "${database.schemaName}".commerce_outbox_events
          (id, order_id, dedupe_key, payload_version, payload_json, state, owner_token,
           lease_expires_at, attempt_count, next_attempt_at, delivered_at,
           permanent_failure_code, last_failure_code, created_at, updated_at, version)
         VALUES ($1, $2, $3, 1, $4, 'PENDING', NULL, NULL, 3, $5, NULL, NULL, NULL, $5, $5, 1)`,
        [
          record.id,
          record.orderId,
          record.dedupeKey,
          JSON.stringify(record.payload),
          record.createdAt,
        ],
      ),
    ).rejects.toMatchObject({ driverError: { code: '23514' } });
    await expect(
      database.source.query(
        `SELECT id FROM "${database.schemaName}".commerce_outbox_events WHERE id = $1`,
        [record.id],
      ),
    ).resolves.toStrictEqual([]);
  });

  it('uses separate transaction connections so only one claimant acquires a locked due event', async () => {
    const timeline = await databaseTimeline();
    const record = {
      ...event(await createOrder(), timeline(-1_000)),
      nextAttemptAt: timeline(0),
    };
    await database.source.transaction(async (manager) => {
      await outbox(manager).insert({ event: record });
    });
    const first = database.source.createQueryRunner();
    await first.connect();
    await first.startTransaction();
    try {
      const firstClaim = await outbox(first.manager).claimDue({
        now: timeline(0),
        leaseUntil: timeline(60_000),
        ownerToken: randomUUID(),
        limit: 1,
      });
      expect(firstClaim.events).toHaveLength(1);
      const secondClaim = await database.withFreshObserver(async (observer) => {
        await observer.startTransaction();
        try {
          const result = await outbox(observer.manager).claimDue({
            now: timeline(0),
            leaseUntil: timeline(60_000),
            ownerToken: randomUUID(),
            limit: 1,
          });
          await observer.commitTransaction();
          return result;
        } catch (error: unknown) {
          await observer.rollbackTransaction();
          throw error;
        }
      });
      expect(secondClaim.events).toStrictEqual([]);
      await first.commitTransaction();
    } finally {
      if (first.isTransactionActive) await first.rollbackTransaction();
      await first.release();
    }
    await expect(
      database.source.query(
        `SELECT state, version FROM "${database.schemaName}".commerce_outbox_events WHERE id = $1`,
        [record.id],
      ),
    ).resolves.toStrictEqual([{ state: 'LEASED', version: 2 }]);
  });

  it.each(['delivered', 'failure'] as const)(
    'rejects a %s mark when its lease expires while it waits for the row lock',
    async (operation) => {
      const ownerToken = randomUUID();
      const eventTimeline = await databaseTimeline();
      const record = event(await createOrder(), eventTimeline(-1_000));
      await database.source.transaction(async (manager) => {
        await expect(outbox(manager).insert({ event: record })).resolves.toMatchObject({
          kind: 'INSERTED',
        });
      });
      const claimTimeline = await databaseTimeline();
      const claimNow = claimTimeline(0);
      const leaseUntil = claimTimeline(1_500);
      const claimed = await database.source.transaction(async (manager) =>
        outbox(manager).claimDue({ now: claimNow, leaseUntil, ownerToken, limit: 100 }),
      );
      const attempt = claimed.events.find((candidate) => candidate.id === record.id);
      if (attempt === undefined) throw new Error('Expected the event to be leased.');

      const holder = database.source.createQueryRunner();
      const contender = database.source.createQueryRunner();
      try {
        await holder.connect();
        await contender.connect();
        await holder.startTransaction('READ COMMITTED');
        await contender.startTransaction('READ COMMITTED');
        await holder.query("SET LOCAL statement_timeout = '12s'");
        await contender.query("SET LOCAL statement_timeout = '12s'");
        const holderPid = await backendPid(holder);
        const contenderPid = await backendPid(contender);
        await expect(
          holder.query(
            `SELECT id FROM "${database.schemaName}".commerce_outbox_events
             WHERE id = $1 FOR UPDATE`,
            [record.id],
          ),
        ).resolves.toStrictEqual([{ id: record.id }]);
        const [markClock] = await database.source.query<{ readonly now: Date }[]>(
          'SELECT clock_timestamp() AS now',
        );
        if (markClock === undefined) throw new Error('Expected a PostgreSQL mark clock sample.');
        const markedAt = new Date(markClock.now).toISOString();
        const result =
          operation === 'delivered'
            ? outbox(contender.manager).markDelivered({
                eventId: record.id,
                ownerToken,
                expectedVersion: attempt.version,
                deliveredAt: markedAt,
              })
            : outbox(contender.manager).markFailure({
                eventId: record.id,
                ownerToken,
                expectedVersion: attempt.version,
                failedAt: markedAt,
                nextAttemptAt: new Date(new Date(markedAt).getTime() + 1_000).toISOString(),
                terminalFailureCode: null,
                lastFailureCode: 'SYNTHETIC_FAILURE',
              });
        await database.withFreshObserver(async (observer) => {
          const deadline = Date.now() + 5_000;
          while (Date.now() < deadline) {
            const [activity] = await observer.manager.query<
              {
                readonly blockers: readonly number[];
                readonly wait: string | null;
              }[]
            >(
              `SELECT pg_blocking_pids(pid) AS blockers, wait_event_type AS wait
               FROM pg_stat_activity WHERE pid = $1`,
              [contenderPid],
            );
            if (activity?.wait === 'Lock' && activity.blockers.includes(holderPid)) break;
            await delay(25);
          }
          const [activity] = await observer.manager.query<
            {
              readonly blockers: readonly number[];
              readonly wait: string | null;
            }[]
          >(
            `SELECT pg_blocking_pids(pid) AS blockers, wait_event_type AS wait
             FROM pg_stat_activity WHERE pid = $1`,
            [contenderPid],
          );
          expect(activity?.wait).toBe('Lock');
          expect(activity?.blockers).toContain(holderPid);
          while (Date.now() < deadline) {
            const [leaseClock] = await observer.manager.query<{ readonly expired: boolean }[]>(
              'SELECT clock_timestamp() >= $1 AS expired',
              [leaseUntil],
            );
            if (leaseClock?.expired === true) return;
            await delay(25);
          }
          throw new Error('Expected the PostgreSQL clock to pass the held lease expiry.');
        });
        await holder.commitTransaction();
        await expect(result).resolves.toStrictEqual({ kind: 'LEASE_EXPIRED' });
        await contender.commitTransaction();
      } finally {
        if (holder.isTransactionActive) await holder.rollbackTransaction();
        if (contender.isTransactionActive) await contender.rollbackTransaction();
        await Promise.all([holder.release(), contender.release()]);
      }
      await expect(
        database.source.query(
          `SELECT state, owner_token AS "ownerToken", lease_expires_at AS "leaseExpiresAt",
                  version FROM "${database.schemaName}".commerce_outbox_events WHERE id = $1`,
          [record.id],
        ),
      ).resolves.toStrictEqual([
        {
          state: 'LEASED',
          ownerToken,
          leaseExpiresAt: new Date(leaseUntil),
          version: attempt.version,
        },
      ]);
    },
  );

  it('records one concurrent synthetic delivery after an observable unique-key wait', async () => {
    const record = event(await createOrder());
    const delivery = {
      id: randomUUID(),
      outboxEventId: record.id,
      dedupeKey: record.id,
      payloadDigest: 'opaque-concurrent-digest',
      deliveredAt: '2026-12-07T14:00:00.000Z',
    };
    await database.source.transaction(async (manager) => {
      await expect(outbox(manager).insert({ event: record })).resolves.toMatchObject({
        kind: 'INSERTED',
      });
    });

    const holder = database.source.createQueryRunner();
    const contender = database.source.createQueryRunner();
    try {
      await holder.connect();
      await contender.connect();
      await holder.startTransaction('READ COMMITTED');
      await contender.startTransaction('READ COMMITTED');
      await holder.query("SET LOCAL statement_timeout = '12s'");
      await contender.query("SET LOCAL statement_timeout = '12s'");
      const holderPid = await backendPid(holder);
      const contenderPid = await backendPid(contender);
      expect(holderPid).not.toBe(contenderPid);
      await expect(deliveries(holder.manager).recordOnce({ delivery })).resolves.toStrictEqual({
        kind: 'RECORDED',
      });

      const duplicate = deliveries(contender.manager).recordOnce({
        delivery: { ...delivery, id: randomUUID() },
      });
      await database.withFreshObserver(async (observer) => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const [activity] = await observer.manager.query<
            {
              readonly blockers: readonly number[];
              readonly wait: string | null;
            }[]
          >(
            `SELECT pg_blocking_pids(pid) AS blockers, wait_event_type AS wait
             FROM pg_stat_activity WHERE pid = $1`,
            [contenderPid],
          );
          if (activity?.wait === 'Lock' && activity.blockers.includes(holderPid)) return;
          await delay(25);
        }
        throw new Error('Expected the duplicate delivery writer to wait on its transaction peer.');
      });

      await holder.commitTransaction();
      await expect(duplicate).resolves.toStrictEqual({ kind: 'DUPLICATE' });
      await contender.commitTransaction();
    } finally {
      if (holder.isTransactionActive) await holder.rollbackTransaction();
      if (contender.isTransactionActive) await contender.rollbackTransaction();
      await Promise.all([holder.release(), contender.release()]);
    }
    await expect(
      database.source.query(
        `SELECT outbox_event_id AS "outboxEventId", dedupe_key AS "dedupeKey",
                payload_digest AS "payloadDigest"
         FROM "${database.schemaName}".synthetic_notification_deliveries
         WHERE outbox_event_id = $1`,
        [record.id],
      ),
    ).resolves.toStrictEqual([
      {
        outboxEventId: record.id,
        dedupeKey: record.id,
        payloadDigest: delivery.payloadDigest,
      },
    ]);
  });

  it('upgrades populated P3 order storage through the configured migration list', async () => {
    const plan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(
        randomBytes(32).toString('hex'),
        await allocateLoopbackPort(),
      ),
    );
    const run = await startIsolatedPostgres(plan);
    const settings = createIsolatedPostgresDatabaseOptions(plan);
    const options = createIdentityDatabaseOptions(settings);
    if (!Array.isArray(options.migrations)) throw new Error('Expected configured migrations.');
    const priorOptions = {
      ...options,
      migrations: options.migrations.filter(
        (migration): migration is Function =>
          typeof migration === 'function' &&
          migration.name !== 'AddCommerceOutboxNotificationDelivery1761609600000',
      ),
    };
    const actorId = randomUUID();
    const cartId = randomUUID();
    const orderId = randomUUID();
    const timestamp = '2026-12-07T14:00:00.000Z';
    try {
      await run.migrate({ createDataSource: () => new DataSource(priorOptions) });
      const prior = new DataSource(priorOptions);
      await prior.initialize();
      await prior.query(
        `INSERT INTO "${plan.schemaName}".commerce_carts
          (id, actor_id, created_at, updated_at, version) VALUES ($1, $2, $3, $3, 1)`,
        [cartId, actorId, timestamp],
      );
      await prior.query(
        `INSERT INTO "${plan.schemaName}".commerce_orders
          (id, actor_id, cart_id, currency_code, total_minor_units, status, created_at, updated_at, version)
         VALUES ($1, $2, $3, 'USD', 20, 'RESERVED', $4, $4, 1)`,
        [orderId, actorId, cartId, timestamp],
      );
      await prior.destroy();

      const upgraded = createIdentityDataSource(settings);
      await upgraded.initialize();
      await upgraded.runMigrations();
      await expect(
        upgraded.query(`SELECT id FROM "${plan.schemaName}".commerce_orders WHERE id = $1`, [
          orderId,
        ]),
      ).resolves.toStrictEqual([{ id: orderId }]);
      await expect(
        upgraded.query(`SELECT to_regclass($1) AS outbox`, [
          `${plan.schemaName}.commerce_outbox_events`,
        ]),
      ).resolves.toStrictEqual([{ outbox: `${plan.schemaName}.commerce_outbox_events` }]);
      await upgraded.destroy();
    } finally {
      await run.cleanup();
    }
  });
});
