import { randomUUID } from 'node:crypto';

import { TypeOrmCatalogMediaBindingFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-media-binding.factory';
import type { RepoCheckOutboxLeaseInput } from '../../src/modules/commerce/application/contracts/commerce-outbox-event.contracts';
import { DispatchCommerceOutboxUseCase } from '../../src/modules/commerce/application/services/dispatch-commerce-outbox';
import { PersistedSyntheticNotificationSink } from '../../src/modules/commerce/application/services/persisted-synthetic-notification-sink';
import { TypeOrmCommerceOutboxEventRepository } from '../../src/modules/commerce/infrastructure/persistence/repositories/typeorm-commerce-outbox-event.repository';
import { TypeOrmCommerceOutboxDispatchTransactionAdapter } from '../../src/modules/commerce/infrastructure/persistence/typeorm-commerce-outbox-dispatch-transaction.adapter';
import { TypeOrmCommerceTransactionScopeFactory } from '../../src/modules/commerce/infrastructure/persistence/typeorm-commerce-transaction-scope.factory';
import { TypeOrmMediaCatalogBindingFactory } from '../../src/modules/media/infrastructure/persistence/typeorm-media-catalog-binding.factory';
import { backendPid } from '../fixtures/catalog-publication-lock.fixture';
import { FundingLedgerFixture } from './commerce-funding-ledger.fixture';
import { shiftDispatchTime, SyntheticDispatchFixture } from './commerce-synthetic-dispatch.fixture';

const idle = {
  claimedCount: 0,
  deliveredCount: 0,
  retryScheduledCount: 0,
  terminalFailureCount: 0,
};
const delivered = { ...idle, claimedCount: 1, deliveredCount: 1 };
const retryScheduled = { ...idle, claimedCount: 1, retryScheduledCount: 1 };
const terminalFailure = { ...idle, claimedCount: 1, terminalFailureCount: 1 };
const ids = { create: randomUUID };

describe('COM-13 synthetic outbox dispatcher on migrated PostgreSQL', () => {
  let database: FundingLedgerFixture;
  let fixture: SyntheticDispatchFixture;

  beforeAll(async () => {
    database = await FundingLedgerFixture.start();
    fixture = new SyntheticDispatchFixture(database);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fixture?.clearDispatchRows();
  });

  afterAll(async () => {
    await database?.stop();
  });

  function worker(
    sink = new PersistedSyntheticNotificationSink(ids),
  ): DispatchCommerceOutboxUseCase {
    const transactions = new TypeOrmCommerceOutboxDispatchTransactionAdapter({
      dataSource: database.source,
    });
    return new DispatchCommerceOutboxUseCase({ transactions, sink, ids });
  }

  it('observes only committed outbox rows across connections and leaves the settlement intact', async () => {
    const now = await fixture.clock();
    const rolledBack = await fixture.event(now);
    const committed = await fixture.event(now);
    const sink = new PersistedSyntheticNotificationSink(ids);
    const dispatch = worker(sink);
    const invoked = jest.spyOn(sink, 'deliver');
    const settlementScope = jest.spyOn(TypeOrmCommerceTransactionScopeFactory, 'withManager');
    const catalogMedia = jest.spyOn(TypeOrmCatalogMediaBindingFactory, 'withManager');
    const mediaBridge = jest.spyOn(TypeOrmMediaCatalogBindingFactory, 'createForLockedRevision');
    const producer = database.source.createQueryRunner();
    await producer.connect();
    await producer.startTransaction();
    try {
      await fixture.insert(producer.manager, rolledBack);
      await expect(
        producer.manager.query(`SELECT id FROM ${fixture.outboxTable} WHERE id = $1`, [
          rolledBack.id,
        ]),
      ).resolves.toStrictEqual([{ id: rolledBack.id }]);
      await database.withFreshObserver(async (observer) => {
        expect(await backendPid(observer)).not.toBe(await backendPid(producer));
      });
      await expect(dispatch.execute({ now, limit: 1 })).resolves.toStrictEqual(idle);
      await expect(fixture.state(rolledBack.id)).resolves.toStrictEqual([]);
      expect(invoked).not.toHaveBeenCalled();
      await producer.rollbackTransaction();
      await expect(dispatch.execute({ now, limit: 1 })).resolves.toStrictEqual(idle);
      await expect(fixture.state(rolledBack.id)).resolves.toStrictEqual([]);
      await expect(fixture.deliveries(rolledBack.id)).resolves.toStrictEqual([]);

      await producer.startTransaction();
      await fixture.insert(producer.manager, committed);
      await expect(dispatch.execute({ now, limit: 1 })).resolves.toStrictEqual(idle);
      expect(invoked).not.toHaveBeenCalled();
      await producer.commitTransaction();

      const before = await fixture.settlement(committed);
      expect(before).toMatchObject([
        {
          order: { status: 'CAPTURED' },
          attempt: { state: 'CAPTURED' },
          reservation: { state: 'CAPTURED' },
          funding: { captured_minor_units: 20, held_minor_units: 0 },
          reserveReceipt: { state: 'COMPLETED' },
          receipts: 1,
          enrollments: 0,
          seals: 0,
          bindings: 0,
          mediaSources: 0,
          mediaOperations: 0,
        },
      ]);
      await expect(dispatch.execute({ now, limit: 1 })).resolves.toStrictEqual(delivered);
      expect(invoked).toHaveBeenCalledTimes(1);
      expect(invoked.mock.calls[0]?.[0]).toMatchObject({
        eventId: committed.id,
        payload: committed.payload,
      });
      await expect(fixture.state(committed.id)).resolves.toMatchObject([
        { state: 'DELIVERED', ownerToken: null, leaseExpiresAt: null, attemptCount: 0 },
      ]);
      await expect(fixture.deliveries(committed.id)).resolves.toMatchObject([
        { outboxEventId: committed.id, dedupeKey: committed.id },
      ]);
      await expect(dispatch.execute({ now, limit: 1 })).resolves.toStrictEqual(idle);
      expect(invoked).toHaveBeenCalledTimes(1);
      expect(settlementScope).not.toHaveBeenCalled();
      expect(catalogMedia).not.toHaveBeenCalled();
      expect(mediaBridge).not.toHaveBeenCalled();
      await expect(fixture.settlement(committed)).resolves.toStrictEqual(before);
    } finally {
      if (producer.isTransactionActive) await producer.rollbackTransaction();
      await producer.release();
    }
  });

  it('validates tick bounds and claims only the bounded due portion of committed work', async () => {
    const now = await fixture.clock();
    const first = await fixture.event(shiftDispatchTime(now, -2));
    const second = await fixture.event(shiftDispatchTime(now, -1));
    const future = await fixture.event(shiftDispatchTime(now, 1));
    for (const event of [first, second, future]) await fixture.commit(event);
    const dispatch = worker();

    for (const limit of [0, 1.5, 101]) {
      await expect(dispatch.execute({ now, limit })).rejects.toThrow();
    }
    for (const event of [first, second, future]) {
      await expect(fixture.state(event.id)).resolves.toMatchObject([
        { state: 'PENDING', version: 1 },
      ]);
      await expect(fixture.deliveries(event.id)).resolves.toStrictEqual([]);
    }
    await expect(dispatch.execute({ now, limit: 1 })).resolves.toStrictEqual(delivered);
    await expect(fixture.state(first.id)).resolves.toMatchObject([{ state: 'DELIVERED' }]);
    await expect(fixture.state(second.id)).resolves.toMatchObject([{ state: 'PENDING' }]);
    await expect(dispatch.execute({ now, limit: 100 })).resolves.toStrictEqual(delivered);
    await expect(fixture.state(second.id)).resolves.toMatchObject([{ state: 'DELIVERED' }]);
    await expect(fixture.state(future.id)).resolves.toMatchObject([{ state: 'PENDING' }]);
    await expect(dispatch.execute({ now: future.nextAttemptAt, limit: 1 })).resolves.toStrictEqual(
      delivered,
    );
    await expect(fixture.deliveries(future.id)).resolves.toMatchObject([{ dedupeKey: future.id }]);
  });

  it('terminalizes unreadable or misbound payloads without sending them or blocking a valid neighbor', async () => {
    const now = await fixture.clock();
    const malformed = await fixture.event(now);
    const misbound = await fixture.event(now);
    const valid = await fixture.event(now);
    for (const event of [malformed, misbound, valid]) await fixture.commit(event);
    const syntheticMarker = 'synthetic-do-not-sink-4fbe57f2';
    await database.source.query(
      `UPDATE ${fixture.outboxTable} SET payload_json = $2 WHERE id = $1`,
      [malformed.id, `{${syntheticMarker}`],
    );
    await database.source.query(
      `UPDATE ${fixture.outboxTable} SET payload_json = $2 WHERE id = $1`,
      [
        misbound.id,
        JSON.stringify({ ...misbound.payload, eventId: valid.id, orderId: valid.orderId }),
      ],
    );
    const sink = new PersistedSyntheticNotificationSink(ids);
    const invoked = jest.spyOn(sink, 'deliver');
    const dispatch = worker(sink);

    await expect(dispatch.execute({ now, limit: 3 })).resolves.toStrictEqual({
      ...delivered,
      claimedCount: 3,
      terminalFailureCount: 2,
    });
    expect(invoked).toHaveBeenCalledTimes(1);
    expect(invoked.mock.calls[0]?.[0]).toMatchObject({ eventId: valid.id, payload: valid.payload });
    for (const event of [malformed, misbound]) {
      const state = await fixture.state(event.id);
      expect(state).toMatchObject([
        {
          state: 'TERMINAL_FAILED',
          permanentFailureCode: 'OUTBOX_PAYLOAD_INVALID',
          lastFailureCode: 'OUTBOX_PAYLOAD_INVALID',
          ownerToken: null,
          leaseExpiresAt: null,
        },
      ]);
      expect(JSON.stringify(state)).not.toContain(syntheticMarker);
      await expect(fixture.deliveries(event.id)).resolves.toStrictEqual([]);
    }
    await expect(fixture.deliveries(valid.id)).resolves.toMatchObject([{ dedupeKey: valid.id }]);
    await expect(dispatch.execute({ now, limit: 3 })).resolves.toStrictEqual(idle);
  });

  it.each(['returned', 'thrown'] as const)(
    'bounds retries for %s sink failures and rolls back the sink write',
    async (failure) => {
      const now = await fixture.clock();
      const event = await fixture.event(now);
      await fixture.commit(event);
      const before = await fixture.settlement(event);
      const sink = new PersistedSyntheticNotificationSink(ids);
      const realDeliver = sink.deliver.bind(sink);
      const syntheticMarker = 'synthetic-sink-failure-c5cf3fd5';
      const invoked = jest.spyOn(sink, 'deliver').mockImplementation(async (input, deliveries) => {
        await realDeliver(input, deliveries);
        if (failure === 'thrown') throw new Error(syntheticMarker);
        return { kind: 'TRANSIENT_FAILURE', failureCode: syntheticMarker };
      });
      const dispatch = worker(sink);
      const second = shiftDispatchTime(now, 1_000);
      const third = shiftDispatchTime(second, 10_000);

      await expect(dispatch.execute({ now, limit: 1 })).resolves.toStrictEqual(retryScheduled);
      const firstFailure = await fixture.state(event.id);
      expect(firstFailure).toMatchObject([
        {
          state: 'PENDING',
          attemptCount: 1,
          nextAttemptAt: new Date(second),
          ownerToken: null,
          leaseExpiresAt: null,
          permanentFailureCode: null,
          lastFailureCode: 'SYNTHETIC_FAILURE',
        },
      ]);
      expect(JSON.stringify(firstFailure)).not.toContain(syntheticMarker);
      await expect(fixture.deliveries(event.id)).resolves.toStrictEqual([]);
      await expect(
        dispatch.execute({ now: shiftDispatchTime(second, -1), limit: 1 }),
      ).resolves.toStrictEqual(idle);
      expect(invoked).toHaveBeenCalledTimes(1);
      await expect(dispatch.execute({ now: second, limit: 1 })).resolves.toStrictEqual(
        retryScheduled,
      );
      const secondFailure = await fixture.state(event.id);
      expect(secondFailure).toMatchObject([
        {
          state: 'PENDING',
          attemptCount: 2,
          nextAttemptAt: new Date(third),
          ownerToken: null,
          leaseExpiresAt: null,
          permanentFailureCode: null,
          lastFailureCode: 'SYNTHETIC_FAILURE',
        },
      ]);
      expect(JSON.stringify(secondFailure)).not.toContain(syntheticMarker);
      await expect(fixture.deliveries(event.id)).resolves.toStrictEqual([]);
      await expect(
        dispatch.execute({ now: shiftDispatchTime(third, -1), limit: 1 }),
      ).resolves.toStrictEqual(idle);
      expect(invoked).toHaveBeenCalledTimes(2);
      await expect(dispatch.execute({ now: third, limit: 1 })).resolves.toStrictEqual(
        terminalFailure,
      );
      const finalState = await fixture.state(event.id);
      expect(finalState).toMatchObject([
        {
          state: 'TERMINAL_FAILED',
          attemptCount: 3,
          ownerToken: null,
          leaseExpiresAt: null,
          lastFailureCode: 'SYNTHETIC_FAILURE',
        },
      ]);
      expect(JSON.stringify(finalState)).not.toContain(syntheticMarker);
      await expect(
        dispatch.execute({ now: shiftDispatchTime(third, 60_001), limit: 1 }),
      ).resolves.toStrictEqual(idle);
      expect(invoked).toHaveBeenCalledTimes(3);
      await expect(fixture.state(event.id)).resolves.toStrictEqual(finalState);
      await expect(fixture.deliveries(event.id)).resolves.toStrictEqual([]);
      await expect(fixture.settlement(event)).resolves.toStrictEqual(before);
    },
  );

  it('terminalizes an immediate permanent synthetic failure with a bounded safe code', async () => {
    const now = await fixture.clock();
    const event = await fixture.event(now);
    await fixture.commit(event);
    const sink = new PersistedSyntheticNotificationSink(ids);
    const syntheticMarker = 'synthetic-private-diagnostic-f5cbd9cb';
    const invoked = jest.spyOn(sink, 'deliver').mockResolvedValue({
      kind: 'PERMANENT_FAILURE',
      failureCode: syntheticMarker,
    });
    const dispatch = worker(sink);

    await expect(dispatch.execute({ now, limit: 1 })).resolves.toStrictEqual(terminalFailure);
    const state = await fixture.state(event.id);
    expect(state).toMatchObject([
      {
        state: 'TERMINAL_FAILED',
        attemptCount: 1,
        ownerToken: null,
        leaseExpiresAt: null,
        permanentFailureCode: expect.stringMatching(/^[A-Z][A-Z0-9_]+$/),
        lastFailureCode: expect.stringMatching(/^[A-Z][A-Z0-9_]+$/),
      },
    ]);
    expect(JSON.stringify(state)).not.toContain(syntheticMarker);
    await expect(
      dispatch.execute({ now: shiftDispatchTime(now, 60_001), limit: 1 }),
    ).resolves.toStrictEqual(idle);
    expect(invoked).toHaveBeenCalledTimes(1);
    await expect(fixture.deliveries(event.id)).resolves.toStrictEqual([]);
  });

  it('skips a competing claim, recovers an abandoned lease and fences its old owner', async () => {
    const now = await fixture.clock();
    const event = await fixture.event(now);
    await fixture.commit(event);
    const oldOwnerToken = randomUUID();
    const oldLeaseExpiresAt = shiftDispatchTime(now, 60_000);
    const holder = database.source.createQueryRunner();
    await holder.connect();
    await holder.startTransaction();
    const sink = new PersistedSyntheticNotificationSink(ids);
    const dispatch = worker(sink);
    try {
      const claim = await fixture.outbox(holder.manager).claimDue({
        now,
        leaseUntil: oldLeaseExpiresAt,
        ownerToken: oldOwnerToken,
        limit: 1,
      });
      const [oldClaim] = claim.events;
      expect(oldClaim).toMatchObject({ id: event.id, state: 'LEASED', ownerToken: oldOwnerToken });
      if (oldClaim === undefined) throw new Error('Expected the original worker to own a lease.');
      await expect(fixture.state(event.id)).resolves.toMatchObject([{ state: 'PENDING' }]);
      await expect(dispatch.execute({ now, limit: 1 })).resolves.toStrictEqual(idle);
      await holder.commitTransaction();

      await expect(fixture.state(event.id)).resolves.toMatchObject([
        { state: 'LEASED', ownerToken: oldOwnerToken, version: oldClaim.version },
      ]);
      await expect(dispatch.execute({ now, limit: 1 })).resolves.toStrictEqual(idle);
      await expect(dispatch.execute({ now: oldLeaseExpiresAt, limit: 1 })).resolves.toStrictEqual(
        idle,
      );
      await expect(fixture.deliveries(event.id)).resolves.toStrictEqual([]);
      const expiredAt = shiftDispatchTime(await fixture.clock(), -1);
      await database.source.query(
        `UPDATE ${fixture.outboxTable} SET lease_expires_at = $2 WHERE id = $1`,
        [event.id, expiredAt],
      );

      const invoked = jest.spyOn(sink, 'deliver');
      const lock = TypeOrmCommerceOutboxEventRepository.prototype.lockClaimedForDispatch;
      const preLock = jest
        .spyOn(TypeOrmCommerceOutboxEventRepository.prototype, 'lockClaimedForDispatch')
        .mockImplementationOnce(async function (
          this: TypeOrmCommerceOutboxEventRepository,
          input: RepoCheckOutboxLeaseInput,
        ): Promise<boolean> {
          // Hold the replacement worker before its first sink transaction row lock.
          const [replacement] = await fixture.state(event.id);
          expect(replacement).toMatchObject({ state: 'LEASED', attemptCount: 0 });
          expect(replacement?.ownerToken).not.toBe(oldOwnerToken);
          expect(replacement?.version).toBeGreaterThan(oldClaim.version);
          const stale = await database.withFreshObserver(async (observer) => {
            await observer.startTransaction();
            try {
              const result = await fixture.outbox(observer.manager).markDelivered({
                eventId: event.id,
                ownerToken: oldOwnerToken,
                expectedVersion: oldClaim.version,
                deliveredAt: input.at,
              });
              await observer.commitTransaction();
              return result;
            } finally {
              if (observer.isTransactionActive) await observer.rollbackTransaction();
            }
          });
          expect(stale).toStrictEqual({ kind: 'OWNER_TOKEN_MISMATCH' });
          await expect(fixture.state(event.id)).resolves.toStrictEqual([replacement]);
          return lock.call(this, input);
        });
      await expect(
        worker(sink).execute({ now: await fixture.clock(), limit: 1 }),
      ).resolves.toStrictEqual(delivered);
      expect(preLock).toHaveBeenCalled();
      expect(invoked).toHaveBeenCalledTimes(1);
      await expect(fixture.state(event.id)).resolves.toMatchObject([
        { state: 'DELIVERED', attemptCount: 0, ownerToken: null, leaseExpiresAt: null },
      ]);
      await expect(fixture.deliveries(event.id)).resolves.toMatchObject([{ dedupeKey: event.id }]);
    } finally {
      if (holder.isTransactionActive) await holder.rollbackTransaction();
      await holder.release();
    }
  });

  it('restarts after a durable sink commit and failed acknowledgement without another delivery', async () => {
    const now = await fixture.clock();
    // Recovery must check a committed delivery before deciding that the next failure would exhaust retries.
    const event = { ...(await fixture.event(now)), attemptCount: 2 };
    await fixture.commit(event);
    const before = await fixture.settlement(event);
    const schema = `"${database.schemaName}"`;
    const ackFault = `${schema}.reject_dispatch_test_ack`;
    await database.source.query(
      `CREATE FUNCTION ${ackFault}() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'synthetic dispatch acknowledgement interruption'; END;
       $$`,
    );
    try {
      await database.source.query(
        `CREATE TRIGGER commerce_dispatch_test_ack_fault BEFORE UPDATE ON ${fixture.outboxTable}
         FOR EACH ROW WHEN (NEW.state = 'DELIVERED') EXECUTE FUNCTION ${ackFault}()`,
      );
      await expect(worker().execute({ now, limit: 1 })).rejects.toThrow(
        /^Commerce outbox dispatch did not complete\.$/,
      );
    } finally {
      await database.source.query(
        `DROP TRIGGER IF EXISTS commerce_dispatch_test_ack_fault ON ${fixture.outboxTable}`,
      );
      await database.source.query(`DROP FUNCTION ${ackFault}()`);
    }

    const [abandoned] = await fixture.state(event.id);
    expect(abandoned).toMatchObject({ state: 'LEASED', attemptCount: 2, deliveredAt: null });
    const durableDelivery = await fixture.deliveries(event.id);
    expect(durableDelivery).toMatchObject([
      { outboxEventId: event.id, dedupeKey: event.id, payloadDigest: expect.any(String) },
    ]);
    await expect(worker().execute({ now, limit: 1 })).resolves.toStrictEqual(idle);
    await expect(fixture.deliveries(event.id)).resolves.toStrictEqual(durableDelivery);
    await database.source.query(
      `UPDATE ${fixture.outboxTable} SET lease_expires_at = $2 WHERE id = $1`,
      [event.id, shiftDispatchTime(await fixture.clock(), -1)],
    );

    const restartedSink = new PersistedSyntheticNotificationSink(ids);
    const redelivery = jest.spyOn(restartedSink, 'deliver');
    const restarted = worker(restartedSink);
    await expect(
      restarted.execute({ now: await fixture.clock(), limit: 1 }),
    ).resolves.toStrictEqual(delivered);
    await expect(fixture.deliveries(event.id)).resolves.toStrictEqual(durableDelivery);
    expect(redelivery).not.toHaveBeenCalled();
    await expect(fixture.state(event.id)).resolves.toMatchObject([
      { state: 'DELIVERED', attemptCount: 2, ownerToken: null, leaseExpiresAt: null },
    ]);
    await expect(
      restarted.execute({ now: await fixture.clock(), limit: 1 }),
    ).resolves.toStrictEqual(idle);
    await expect(fixture.settlement(event)).resolves.toStrictEqual(before);
  });

  it('never acknowledges an expired claim whose preexisting delivery digest conflicts', async () => {
    const now = await fixture.clock();
    const event = await fixture.event(now);
    await fixture.commit(event);
    const oldOwnerToken = randomUUID();
    const corruptDigest = 'synthetic-corrupt-digest-9f29008c';
    await database.source.transaction(async (manager) => {
      await manager.query(
        `UPDATE ${fixture.outboxTable} SET state = 'LEASED', owner_token = $2,
                 lease_expires_at = $3, attempt_count = 2, version = version + 1 WHERE id = $1`,
        [event.id, oldOwnerToken, shiftDispatchTime(now, -1)],
      );
      await manager.query(
        `INSERT INTO ${fixture.deliveriesTable}
          (id, outbox_event_id, dedupe_key, payload_digest, delivered_at) VALUES ($1, $2, $2, $3, $4)`,
        [randomUUID(), event.id, corruptDigest, now],
      );
    });
    const original = await fixture.deliveries(event.id);
    expect(original).toMatchObject([{ dedupeKey: event.id, payloadDigest: corruptDigest }]);
    const dispatch = worker();

    await expect(dispatch.execute({ now, limit: 1 })).resolves.toStrictEqual(terminalFailure);
    const state = await fixture.state(event.id);
    expect(state).toMatchObject([
      {
        state: 'TERMINAL_FAILED',
        deliveredAt: null,
        permanentFailureCode: expect.stringMatching(/^[A-Z][A-Z0-9_]+$/),
      },
    ]);
    expect(JSON.stringify(state)).not.toContain(corruptDigest);
    await expect(fixture.deliveries(event.id)).resolves.toStrictEqual(original);
    await expect(dispatch.execute({ now, limit: 1 })).resolves.toStrictEqual(idle);
  });
});
