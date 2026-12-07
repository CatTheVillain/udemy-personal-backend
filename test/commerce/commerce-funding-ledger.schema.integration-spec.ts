import { randomUUID } from 'node:crypto';

import {
  accountSeed,
  admitReceipt,
  completeReceipt,
  FundingLedgerFixture,
  purchaseGraph,
  reserveSuccess,
} from './commerce-funding-ledger.fixture';

describe('Commerce funding ledger on migrated PostgreSQL', () => {
  let database: FundingLedgerFixture;

  beforeAll(async () => {
    database = await FundingLedgerFixture.start();
  });

  afterAll(async () => {
    await database?.stop();
  });

  function tablePresence(tableName: string): Promise<unknown> {
    return database.source.query(
      `SELECT EXISTS (
        SELECT FROM pg_catalog.pg_class table_entry
        JOIN pg_catalog.pg_namespace schema_entry ON schema_entry.oid = table_entry.relnamespace
        WHERE schema_entry.nspname = $1 AND table_entry.relname = $2
          AND table_entry.relkind = 'r'
      ) AS present`,
      [database.schemaName, tableName],
    );
  }

  async function assertMigratedControls(): Promise<void> {
    await expect(tablePresence('catalog_courses')).resolves.toEqual([{ present: true }]);
    await expect(tablePresence('commerce_receipts')).resolves.toEqual([{ present: true }]);
  }

  it('has the Catalog and P1 receipt controls in the selected migrated schema', async () => {
    await assertMigratedControls();
  });

  it.each([
    'commerce_funding_accounts',
    'commerce_carts',
    'commerce_orders',
    'commerce_settlement_attempts',
    'commerce_attempt_reservations',
  ])('registers the required %s table', async (tableName) => {
    await assertMigratedControls();
    await expect(tablePresence(tableName)).resolves.toEqual([{ present: true }]);
  });

  it('registers nonnegative and widened conservation checks for the funding buckets', async () => {
    await assertMigratedControls();
    const rows: unknown = await database.source.query(
      `SELECT pg_get_constraintdef(check_entry.oid) AS definition
       FROM pg_catalog.pg_constraint check_entry
       JOIN pg_catalog.pg_class table_entry ON table_entry.oid = check_entry.conrelid
       JOIN pg_catalog.pg_namespace schema_entry ON schema_entry.oid = table_entry.relnamespace
       WHERE schema_entry.nspname = $1 AND table_entry.relname = 'commerce_funding_accounts'
         AND check_entry.contype = 'c'`,
      [database.schemaName],
    );
    expect(rows).toEqual(
      expect.arrayContaining([
        { definition: expect.stringMatching(/available_minor_units\s*>=\s*0/) },
        { definition: expect.stringMatching(/held_minor_units\s*>=\s*0/) },
        { definition: expect.stringMatching(/captured_minor_units\s*>=\s*0/) },
        { definition: expect.stringMatching(/initial_minor_units\s*>=\s*0/) },
        {
          definition: expect.stringMatching(
            /initial_minor_units\)::bigint.*available_minor_units\)::bigint.*held_minor_units\)::bigint.*captured_minor_units\)::bigint/,
          ),
        },
      ]),
    );
  });

  it('rejects negative money, a broken sum and a valid INTEGER tuple whose sum exceeds INT_MAX', async () => {
    await assertMigratedControls();
    const manager = database.source.manager;
    const maximum = 2_147_483_647;
    const negativeInitial = { ...accountSeed(0), initialMinorUnits: -1 };
    const unconserved = { ...accountSeed(100), initialMinorUnits: 99 };
    const overflow = { ...accountSeed(maximum, 1), initialMinorUnits: maximum };
    for (const invalid of [
      negativeInitial,
      accountSeed(-1, 101),
      accountSeed(101, -1),
      accountSeed(101, 0, -1),
      unconserved,
      overflow,
    ]) {
      await expect(database.insertAccount(manager, invalid)).rejects.toMatchObject({
        driverError: { code: '23514' },
      });
      await expect(database.buckets(manager, invalid.id)).resolves.toStrictEqual([]);
    }

    const boundary = accountSeed(maximum - 3, 1, 2);
    await database.insertAccount(manager, boundary);
    await expect(database.buckets(manager, boundary.id)).resolves.toStrictEqual([
      { initial: maximum, available: maximum - 3, held: 1, captured: 2, version: 1 },
    ]);
  });

  it('enforces distinct funding actor/currency and one Cart, Attempt and Reservation per owner key', async () => {
    await assertMigratedControls();
    const manager = database.source.manager;
    const account = accountSeed(100, 20);
    await database.insertAccount(manager, account);
    await expect(
      database.insertAccount(manager, { ...account, id: randomUUID() }),
    ).rejects.toMatchObject({
      driverError: { code: '23505' },
    });
    await database.insertAccount(manager, { ...account, id: randomUUID(), currencyCode: 'EUR' });
    const cartId = await database.seedCart(account.actorId);
    await expect(database.seedCart(account.actorId)).rejects.toMatchObject({
      driverError: { code: '23505' },
    });
    const graph = purchaseGraph(account, cartId, 20);
    await database.source.transaction(async (transaction) => {
      await admitReceipt(transaction, graph.receipt);
      await database.insertOrderAndAttempt(transaction, graph);
      await database.lockAccount(transaction, account.id);
      await database.insertReservation(transaction, graph);
      await completeReceipt(transaction, graph.receipt, reserveSuccess(graph));
    });
    await expect(
      manager.query(
        `INSERT INTO ${database.table('commerce_settlement_attempts')}
         (id, order_id, state, expires_at, version)
       SELECT $1, order_id, state, expires_at, version
       FROM ${database.table('commerce_settlement_attempts')} WHERE id = $2`,
        [randomUUID(), graph.attemptId],
      ),
    ).rejects.toMatchObject({ driverError: { code: '23505' } });
    const duplicate = { ...graph, reservationId: randomUUID() };
    await expect(database.insertReservation(manager, duplicate)).rejects.toMatchObject({
      driverError: { code: '23505' },
    });
    await expect(
      database.presence(manager, 'commerce_attempt_reservations', graph.reservationId),
    ).resolves.toStrictEqual([{ id: graph.reservationId }]);
  });

  it('rejects dangling and cross-order bindings and preserves referenced history', async () => {
    await assertMigratedControls();
    const account = accountSeed(80, 20);
    const manager = database.source.manager;
    await database.insertAccount(manager, account);
    const cartId = await database.seedCart(account.actorId);
    const graph = purchaseGraph(account, cartId, 20);
    const other = purchaseGraph(account, cartId, 20);
    await database.source.transaction(async (transaction) => {
      await admitReceipt(transaction, graph.receipt);
      await database.insertOrderAndAttempt(transaction, graph);
      await database.insertOrderAndAttempt(transaction, other);
      await database.lockAccount(transaction, account.id);
      await database.insertReservation(transaction, graph);
      await completeReceipt(transaction, graph.receipt, reserveSuccess(graph));
    });

    const cartTable = database.table('commerce_carts');
    const orderTable = database.table('commerce_orders');
    const attemptTable = database.table('commerce_settlement_attempts');
    const reservationTable = database.table('commerce_attempt_reservations');
    const accountTable = database.table('commerce_funding_accounts');
    const receiptTable = database.table('commerce_receipts');
    const missing = randomUUID();
    const invalidUpdates = [
      [`UPDATE ${orderTable} SET cart_id = $1 WHERE id = $2`, missing, graph.orderId],
      [`UPDATE ${attemptTable} SET order_id = $1 WHERE id = $2`, missing, graph.attemptId],
      [`UPDATE ${reservationTable} SET order_id = $1 WHERE id = $2`, missing, graph.reservationId],
      [
        `UPDATE ${reservationTable} SET attempt_id = $1 WHERE id = $2`,
        missing,
        graph.reservationId,
      ],
      [
        `UPDATE ${reservationTable} SET account_id = $1 WHERE id = $2`,
        missing,
        graph.reservationId,
      ],
      [
        `UPDATE ${reservationTable} SET origin_receipt_id = $1 WHERE id = $2`,
        missing,
        graph.reservationId,
      ],
      [
        `UPDATE ${reservationTable} SET order_id = $1 WHERE id = $2`,
        other.orderId,
        graph.reservationId,
      ],
      [
        `UPDATE ${reservationTable} SET attempt_id = $1 WHERE id = $2`,
        other.attemptId,
        graph.reservationId,
      ],
    ];
    for (const [sql, targetId, rowId] of invalidUpdates) {
      if (sql === undefined) throw new Error('Expected a foreign key test statement.');
      await expect(manager.query(sql, [targetId, rowId])).rejects.toMatchObject({
        driverError: { code: '23503' },
      });
    }
    for (const [table, id] of [
      [cartTable, graph.cartId],
      [orderTable, graph.orderId],
      [attemptTable, graph.attemptId],
      [accountTable, graph.account.id],
      [receiptTable, graph.receipt.id],
    ]) {
      await expect(manager.query(`DELETE FROM ${table} WHERE id = $1`, [id])).rejects.toMatchObject(
        {
          driverError: { code: expect.stringMatching(/^(23001|23503)$/) },
        },
      );
      await expect(
        manager.query(`SELECT id FROM ${table} WHERE id = $1`, [id]),
      ).resolves.toStrictEqual([{ id }]);
    }
  });
});
