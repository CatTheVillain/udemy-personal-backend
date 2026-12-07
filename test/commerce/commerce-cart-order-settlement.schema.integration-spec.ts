import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';

import { AppModule } from '../../src/app.module';
import { createIdentityDatabaseOptions } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import { allocateLoopbackPort } from '../fixtures/catalog-publication-lock.fixture';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';
import {
  orderItem,
  publishPair,
  rawOrderItem,
  table,
} from './commerce-cart-order-settlement.fixture';

import { randomUUID } from 'node:crypto';

import {
  prepareAcceptedCatalogInitial,
  publishCatalogInitial,
} from '../fixtures/catalog-publication-lock.fixture';
import {
  accountSeed,
  admitReceipt,
  completeReceipt,
  FundingLedgerFixture,
  purchaseGraph,
  PurchaseGraph,
  reservedAt,
  reserveSuccess,
} from './commerce-funding-ledger.fixture';

interface CatalogPair {
  readonly courseId: string;
  readonly revisionId: string;
}

describe('BCM001-P3-01 Commerce item storage on migrated PostgreSQL', () => {
  let database: FundingLedgerFixture;
  let graph: PurchaseGraph;
  let catalog: CatalogPair;

  beforeAll(async () => {
    database = await FundingLedgerFixture.start();
    const { source, schemaName } = database;
    const accepted = await prepareAcceptedCatalogInitial(source, schemaName, 20);
    const revisionId = await publishCatalogInitial(source, accepted);
    catalog = { courseId: accepted.courseId, revisionId };
    const account = accountSeed(80, 20);
    await database.insertAccount(source.manager, account);
    graph = purchaseGraph(account, await database.seedCart(account.actorId), 20);
    await source.transaction(async (manager) => {
      await admitReceipt(manager, graph.receipt);
      await database.insertOrderAndAttempt(manager, graph);
      await database.lockAccount(manager, account.id);
      await database.insertReservation(manager, graph);
      await completeReceipt(manager, graph.receipt, {
        ...reserveSuccess(graph),
        items: [
          {
            courseId: catalog.courseId,
            courseRevisionId: catalog.revisionId,
            unitPriceMinorUnits: 20,
            currencyCode: 'USD',
            quantity: 1,
            lineTotalMinorUnits: 20,
          },
        ],
      });
    });
  });

  afterAll(async () => {
    await database?.stop();
  });

  async function assertMigratedGraph(): Promise<void> {
    await expect(
      database.source.query(
        `SELECT rev.id AS "revisionId", reservation.id AS "reservationId",
              receipt.state AS "receiptState", account.held_minor_units AS held
       FROM "${database.schemaName}".catalog_course_revisions rev
       JOIN "${database.schemaName}".catalog_courses course
         ON course.id = rev.course_id AND course.current_published_revision_id = rev.id
       JOIN ${database.table('commerce_carts')} cart ON cart.id = $3
       JOIN ${database.table('commerce_orders')} purchase ON purchase.cart_id = cart.id
       JOIN ${database.table('commerce_settlement_attempts')} attempt ON attempt.order_id = purchase.id
       JOIN ${database.table('commerce_attempt_reservations')} reservation ON reservation.attempt_id = attempt.id
       JOIN ${database.table('commerce_receipts')} receipt ON receipt.id = reservation.origin_receipt_id
       JOIN ${database.table('commerce_funding_accounts')} account ON account.id = reservation.account_id
       WHERE rev.course_id = $1 AND rev.id = $2`,
        [catalog.courseId, catalog.revisionId, graph.cartId],
      ),
    ).resolves.toStrictEqual([
      {
        revisionId: catalog.revisionId,
        reservationId: graph.reservationId,
        receiptState: 'COMPLETED',
        held: 20,
      },
    ]);
  }

  async function insertItem(
    table: string,
    sql: string,
    values: readonly unknown[],
  ): Promise<unknown> {
    try {
      return await database.source.query(sql, [...values]);
    } catch (error) {
      if (error instanceof Error && 'code' in error) {
        process.stderr.write(`BCM001-P3-01 ${table} SQLSTATE ${String(error.code)}\n`);
      }
      throw error;
    }
  }

  it('reads the published Catalog revision, completed receipt and P2 graph control', async () => {
    await assertMigratedGraph();
    const version: unknown = await database.source.query('SHOW server_version');
    process.stdout.write(
      `BCM001-P3-01 migrated control ${database.schemaName} ${JSON.stringify(version)}\n`,
    );
  });

  it('inserts a valid CartItem in its migrated owner', async () => {
    await assertMigratedGraph();
    const id = randomUUID();
    await expect(
      insertItem(
        'commerce_cart_items',
        `INSERT INTO "${database.schemaName}".commerce_cart_items
       (id, cart_id, course_id, quantity, created_at, updated_at, version)
       VALUES ($1, $2, $3, 1, $4, $4, 0) RETURNING id`,
        [id, graph.cartId, catalog.courseId, reservedAt],
      ),
    ).resolves.toStrictEqual([{ id }]);
  });

  it('inserts a valid immutable OrderItem for the exact published revision pair', async () => {
    await assertMigratedGraph();
    const id = randomUUID();
    await expect(
      insertItem(
        'commerce_order_items',
        `INSERT INTO "${database.schemaName}".commerce_order_items
       (id, order_id, course_id, course_revision_id, unit_price_minor_units,
        currency_code, quantity, line_total_minor_units, position)
       VALUES ($1, $2, $3, $4, 20, 'USD', 1, 20, 0) RETURNING id`,
        [id, graph.orderId, catalog.courseId, catalog.revisionId],
      ),
    ).resolves.toStrictEqual([{ id }]);
  });

  it('checks Cart membership constraints and permits a request for an absent Catalog course', async () => {
    const id = randomUUID();
    const courseId = randomUUID();
    const cartItems = table(database, 'commerce_cart_items');
    const insert = (
      itemId: string,
      cartId: string,
      course: string,
      quantity: number,
      version: number,
    ): Promise<unknown> =>
      database.source.query(
        `INSERT INTO ${cartItems}
         (id, cart_id, course_id, quantity, created_at, updated_at, version)
         VALUES ($1, $2, $3, $4, $5, $5, $6) RETURNING id`,
        [itemId, cartId, course, quantity, reservedAt, version],
      );
    await expect(
      database.source.query(
        `SELECT id FROM "${database.schemaName}".catalog_courses WHERE id = $1`,
        [courseId],
      ),
    ).resolves.toStrictEqual([]);
    await expect(insert(id, graph.cartId, courseId, 1, 0)).resolves.toStrictEqual([{ id }]);
    await expect(insert(randomUUID(), graph.cartId, courseId, 1, 0)).rejects.toMatchObject({
      code: '23505',
    });
    await expect(insert(randomUUID(), randomUUID(), courseId, 1, 0)).rejects.toMatchObject({
      code: '23503',
    });
    await expect(insert(randomUUID(), graph.cartId, randomUUID(), 2, 0)).rejects.toMatchObject({
      code: '23514',
    });
    await expect(insert(randomUUID(), graph.cartId, randomUUID(), 1, -1)).rejects.toMatchObject({
      code: '23514',
    });
  });

  it('checks immutable OrderItem owner and revision pair, money, currency, position and membership', async () => {
    const first = await publishPair(database);
    const second = await publishPair(database);
    const pair = await publishPair(database);
    const zero = orderItem(graph.orderId, first, 3, 0);
    const maximum = orderItem(graph.orderId, second, 3, 2_147_483_647);
    const candidate = orderItem(graph.orderId, pair, 4, 20);
    const manager = database.source.manager;
    await expect(rawOrderItem(database, manager, zero)).resolves.toStrictEqual([{ id: zero.id }]);
    await expect(rawOrderItem(database, manager, maximum)).resolves.toStrictEqual([
      { id: maximum.id },
    ]);
    await expect(
      rawOrderItem(database, manager, { ...zero, id: randomUUID() }),
    ).rejects.toMatchObject({ code: '23505' });
    for (const invalid of [
      { ...candidate, orderId: randomUUID() },
      { ...candidate, courseRevisionId: randomUUID() },
      { ...candidate, courseRevisionId: first.courseRevisionId },
    ]) {
      await expect(rawOrderItem(database, manager, invalid)).rejects.toMatchObject({
        code: '23503',
      });
    }
    for (const invalid of [
      { ...candidate, currencyCode: 'usd' },
      { ...candidate, position: -1 },
      { ...candidate, unitPriceMinorUnits: -1, lineTotalMinorUnits: -1 },
      { ...candidate, lineTotalMinorUnits: -1 },
      { ...candidate, lineTotalMinorUnits: 21 },
    ]) {
      await expect(rawOrderItem(database, manager, invalid)).rejects.toMatchObject({
        code: '23514',
      });
    }
    await expect(
      database.source.query(
        `INSERT INTO ${table(database, 'commerce_order_items')}
       (id, order_id, course_id, course_revision_id, unit_price_minor_units,
        currency_code, quantity, line_total_minor_units, position)
       VALUES ($1,$2,$3,$4,20,'USD',2,20,4)`,
        [candidate.id, candidate.orderId, candidate.courseId, candidate.courseRevisionId],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      database.source.query(
        `SELECT unit_price_minor_units AS price, line_total_minor_units AS total FROM ${table(database, 'commerce_order_items')}
       WHERE id = ANY($1) ORDER BY unit_price_minor_units`,
        [[zero.id, maximum.id]],
      ),
    ).resolves.toStrictEqual([
      { price: 0, total: 0 },
      { price: 2_147_483_647, total: 2_147_483_647 },
    ]);
  });
});

const migrationId = '1761523200000';
const cliDataSource = 'src/modules/identity/infrastructure/persistence/identity-data-source.ts';
const registeredTables = [
  'commerce_carts',
  'commerce_cart_items',
  'commerce_orders',
  'commerce_order_items',
  'commerce_settlement_attempts',
  'commerce_attempt_reservations',
];

async function graphSnapshot(source: DataSource, schema: string): Promise<unknown> {
  return source.query(`
    SELECT to_jsonb(cart) AS cart, to_jsonb(purchase) AS purchase, to_jsonb(attempt) AS attempt,
      to_jsonb(reservation) AS reservation, to_jsonb(account) AS account, to_jsonb(receipt) AS receipt
      FROM "${schema}".commerce_carts cart
      JOIN "${schema}".commerce_orders purchase ON purchase.cart_id = cart.id
      JOIN "${schema}".commerce_settlement_attempts attempt ON attempt.order_id = purchase.id
      JOIN "${schema}".commerce_attempt_reservations reservation ON reservation.attempt_id = attempt.id
      JOIN "${schema}".commerce_funding_accounts account ON account.id = reservation.account_id
      JOIN "${schema}".commerce_receipts receipt ON receipt.id = reservation.origin_receipt_id`);
}

async function seedUpgradeGraph(source: DataSource, schema: string): Promise<PurchaseGraph> {
  const graph = purchaseGraph(accountSeed(80, 20), randomUUID(), 20);
  await source.transaction(async (manager) => {
    await admitReceipt(manager, graph.receipt);
    await manager.query(
      `INSERT INTO "${schema}".commerce_funding_accounts
       VALUES ($1,$2,'USD',100,80,20,0,$3,$3,1)`,
      [graph.account.id, graph.account.actorId, reservedAt],
    );
    await manager.query(`INSERT INTO "${schema}".commerce_carts VALUES ($1,$2,$3,$3,1)`, [
      graph.cartId,
      graph.account.actorId,
      reservedAt,
    ]);
    await manager.query(
      `INSERT INTO "${schema}".commerce_orders VALUES ($1,$2,$3,'USD',20,'RESERVED',$4,$4,1)`,
      [graph.orderId, graph.account.actorId, graph.cartId, reservedAt],
    );
    await manager.query(
      `INSERT INTO "${schema}".commerce_settlement_attempts
        (id, order_id, state, expires_at, version) VALUES ($1,$2,'RESERVED',$3,1)`,
      [graph.attemptId, graph.orderId, reserveSuccess(graph).reservation.expiresAt],
    );
    await manager.query(
      `INSERT INTO "${schema}".commerce_attempt_reservations
        (id, attempt_id, order_id, account_id, held_minor_units, state, reserved_at, origin_receipt_id, version)
        VALUES ($1,$2,$3,$4,20,'RESERVED',$5,$6,1)`,
      [
        graph.reservationId,
        graph.attemptId,
        graph.orderId,
        graph.account.id,
        reservedAt,
        graph.receipt.id,
      ],
    );
    await completeReceipt(manager, graph.receipt, reserveSuccess(graph));
  });
  return graph;
}

async function assertAppSchema(source: DataSource, schema: string): Promise<void> {
  const metadata = source.entityMetadatas.filter((entity) =>
    registeredTables.includes(entity.tableName),
  );
  expect(metadata.map((entity) => entity.tableName).sort()).toStrictEqual(
    [...registeredTables].sort(),
  );
  expect(
    source.migrations.filter((migration) => migration.constructor.name.endsWith(migrationId)),
  ).toHaveLength(1);
  for (const entity of metadata) {
    expect(entity.schema).toBe(schema);
    await expect(
      source.query(
        'SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY column_name',
        [schema, entity.tableName],
      ),
    ).resolves.toStrictEqual(
      entity.columns
        .map((column) => column.databaseName)
        .sort()
        .map((column_name) => ({ column_name })),
    );
  }
}

it('upgrades a populated P2 schema through the configured migration CLI and bootstraps normal AppModule', async () => {
  const plan = createIsolatedPostgresPlan(
    createIsolatedPostgresEnvironment(
      randomBytes(32).toString('hex'),
      await allocateLoopbackPort(),
    ),
  );
  const run = await startIsolatedPostgres(plan);
  const settings = createIsolatedPostgresDatabaseOptions(plan);
  const schema = plan.schemaName;
  const prior = new DataSource({
    ...createIdentityDatabaseOptions(settings),
    migrations: Object.values(createIdentityDatabaseOptions(settings).migrations ?? {}).filter(
      (candidate) => typeof candidate === 'function' && !candidate.name.endsWith(migrationId),
    ),
  });
  const environment = {
    DATABASE_HOST: settings.host,
    DATABASE_PORT: String(settings.port),
    DATABASE_USERNAME: settings.username,
    DATABASE_PASSWORD: settings.password,
    DATABASE_NAME: settings.database,
    DATABASE_SCHEMA: schema,
    IDENTITY_THROTTLE_HMAC_SECRET: randomBytes(32).toString('base64url'),
  };
  try {
    await run.migrate({ createDataSource: () => new DataSource(prior.options) });
    await prior.initialize();
    const graph = await seedUpgradeGraph(prior, schema);
    const before = await graphSnapshot(prior, schema);
    expect(before).toStrictEqual([
      {
        cart: expect.objectContaining({ id: graph.cartId }),
        purchase: expect.objectContaining({ id: graph.orderId }),
        attempt: expect.objectContaining({ id: graph.attemptId }),
        reservation: expect.objectContaining({ id: graph.reservationId }),
        account: expect.objectContaining({ id: graph.account.id, held_minor_units: 20 }),
        receipt: expect.objectContaining({ id: graph.receipt.id, state: 'COMPLETED' }),
      },
    ]);
    await expect(
      prior.query('SELECT to_regclass($1) AS present', [`${schema}.commerce_order_items`]),
    ).resolves.toStrictEqual([{ present: null }]);
    const cli = await promisify(execFile)(
      process.execPath,
      [
        '--conditions=development',
        '-r',
        'ts-node/register',
        'node_modules/typeorm/cli.js',
        'migration:run',
        '-d',
        cliDataSource,
      ],
      { env: { ...process.env, ...environment }, timeout: 60_000, windowsHide: true },
    );
    expect(cli.stdout).toMatch(
      new RegExp(`Migration [A-Za-z]+${migrationId} has been executed successfully`),
    );
    await expect(graphSnapshot(prior, schema)).resolves.toStrictEqual(before);
    await expect(
      prior.query(
        `INSERT INTO "${schema}".commerce_attempt_reservations
         (id, attempt_id, order_id, account_id, held_minor_units, state, reserved_at,
          captured_at, released_at, expired_at, origin_receipt_id, version)
         SELECT $1, attempt_id, order_id, account_id, held_minor_units, state, reserved_at,
                captured_at, released_at, expired_at, origin_receipt_id, version
         FROM "${schema}".commerce_attempt_reservations WHERE id = $2`,
        [randomUUID(), graph.reservationId],
      ),
    ).rejects.toMatchObject({
      code: '23505',
      constraint: 'uq_commerce_attempt_reservations_attempt',
    });
    await expect(
      prior.query(
        `UPDATE "${schema}".commerce_funding_accounts SET available_minor_units = 81 WHERE id = $1`,
        [graph.account.id],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      prior.query(`DELETE FROM "${schema}".commerce_receipts WHERE id = $1`, [graph.receipt.id]),
    ).rejects.toMatchObject({ code: expect.stringMatching(/^(23001|23503)$/) });
    await expect(
      prior.query(`SELECT timestamp FROM "${schema}".migrations WHERE timestamp = $1`, [
        migrationId,
      ]),
    ).resolves.toStrictEqual([{ timestamp: migrationId }]);
    const previous = new Map(Object.keys(environment).map((key) => [key, process.env[key]]));
    Object.assign(process.env, environment);
    try {
      const app = await NestFactory.create(AppModule, { abortOnError: false, logger: false });
      try {
        await app.init();
        await assertAppSchema(app.get(DataSource), schema);
      } finally {
        await app.close();
      }
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    const registry = await promisify(execFile)(
      process.execPath,
      [
        '--conditions=development',
        '-r',
        'ts-node/register',
        '-e',
        `const source = require('./${cliDataSource}').default;
         source.initialize().then(async () => {
           try {
             const tables = source.entityMetadatas.map(({ tableName }) => tableName);
             const migrations = source.migrations.map((migration) => migration.constructor.name);
             process.stdout.write(JSON.stringify({ tables, migrations }));
           } finally {
             await source.destroy();
           }
         }).catch(() => { process.exitCode = 1; });`,
      ],
      { env: { ...process.env, ...environment }, timeout: 60_000, windowsHide: true },
    );
    const cliMetadata: unknown = JSON.parse(registry.stdout);
    expect(cliMetadata).toMatchObject({
      tables: expect.arrayContaining(registeredTables),
      migrations: expect.arrayContaining([expect.stringMatching(new RegExp(`${migrationId}$`))]),
    });
    process.stdout.write(`BCM001-P3-01 upgrade and runtime registration ${schema}\n`);
  } finally {
    try {
      if (prior.isInitialized) await prior.destroy();
    } finally {
      await run.cleanup();
    }
  }
});
