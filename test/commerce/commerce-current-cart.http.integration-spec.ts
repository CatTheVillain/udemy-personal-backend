import { randomBytes, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';

import { INestApplication } from '@nestjs/common';
import { Test as NestTest } from '@nestjs/testing';
import request, { Response, Test } from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../src/app.module';
import { ApplicationOptions, configureApplication } from '../../src/main';
import { COMMERCE_RESERVE_CLOCK } from '../../src/modules/commerce/application/contracts/reserve-current-cart.contracts';
import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import { allocateLoopbackPort, backendPid } from '../fixtures/catalog-publication-lock.fixture';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';
import {
  canonicalHash,
  CurrentCartDatabase,
  reserveDurationMs,
} from './commerce-current-cart.fixture';

const origin = 'http://localhost:4200';
const cartPath = '/api/v1/carts/current';
const authPath = '/api/v1/auth';
const postgresIntegerMax = 2_147_483_647;
const businessInstant = '2030-02-03T04:05:06.789Z';
const advancedInstant = '2030-02-04T04:05:06.789Z';
const utf8Bom = '\uFEFF';

interface ActorSession {
  readonly id: string;
  readonly cookie: string;
  readonly csrfToken: string;
}

type CartCompetitor = 'reserve' | 'same-key reserve' | 'add' | 'remove';

describe('Current Cart and full-Cart reserve HTTP', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let fixture: CurrentCartDatabase;
  let schemaName: string;
  let cleanup: (() => Promise<void>) | undefined;
  const prior = new Map<string, string | undefined>();
  const now = jest.fn(() => businessInstant);

  beforeAll(async () => {
    const plan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(
        randomBytes(32).toString('hex'),
        await allocateLoopbackPort(),
      ),
    );
    const run = await startIsolatedPostgres(plan);
    cleanup = (): Promise<void> => run.cleanup();
    await run.migrate({ createDataSource: createIdentityDataSource });
    schemaName = plan.schemaName;

    const database = createIsolatedPostgresDatabaseOptions(plan);
    dataSource = createIdentityDataSource(database);
    await dataSource.initialize();
    fixture = new CurrentCartDatabase(dataSource, schemaName);

    for (const [key, value] of Object.entries({
      NODE_ENV: 'test',
      CORS_ALLOWED_ORIGINS: origin,
      IDENTITY_THROTTLE_HMAC_SECRET: randomBytes(32).toString('base64url'),
      COMMERCE_CURRENCY_CODE: 'USD',
      DATABASE_HOST: database.host,
      DATABASE_PORT: String(database.port),
      DATABASE_USERNAME: plan.databaseUser,
      DATABASE_PASSWORD: plan.environment.IDENTITY_TEST_DATABASE_PASSWORD,
      DATABASE_NAME: plan.databaseName,
      DATABASE_SCHEMA: plan.schemaName,
    })) {
      prior.set(key, process.env[key]);
      process.env[key] = value;
    }
  });

  beforeEach(async () => {
    now.mockReset().mockReturnValue(businessInstant);
    // Give each case an independent real authentication limiter and source-key namespace.
    process.env.IDENTITY_THROTTLE_HMAC_SECRET = randomBytes(32).toString('base64url');
    const composition = await NestTest.createTestingModule({ imports: [AppModule] })
      .overrideProvider(COMMERCE_RESERVE_CLOCK)
      .useValue({ now })
      .compile();
    app = composition.createNestApplication({ logger: false });
    configureApplication(
      app,
      new ApplicationOptions(
        undefined,
        new Writable({
          write(_chunk, _encoding, callback): void {
            callback();
          },
        }),
      ),
    );
    await app.listen(0, '127.0.0.1');
  });

  afterEach(async () => {
    await app?.close();
  });

  afterAll(async () => {
    try {
      if (dataSource?.isInitialized) await dataSource.destroy();
    } finally {
      try {
        await cleanup?.();
      } finally {
        for (const [key, value] of prior) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    }
  });

  it('GET returns the signed-in actor’s persisted Cart in one envelope', async () => {
    const actor = await signIn(app);
    const cartId = randomUUID();
    await dataSource.query(
      `INSERT INTO "${schemaName}".commerce_carts (id, actor_id, created_at, updated_at, version)
       VALUES ($1, $2, now(), now(), 1)`,
      [cartId, actor.id],
    );
    const response = await fixture.whileCartLocked(actor.id, () =>
      request(app.getHttpServer()).get(cartPath).set('Cookie', actor.cookie),
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ data: { cartId, items: [] } });
  });

  it('keeps GET query-only and limits add, list and bodyless removal to each actor’s Cart', async () => {
    const owner = await signIn(app);
    const other = await signIn(app);
    const course = await fixture.publish(25);
    const otherCourse = await fixture.publish(50);

    await expectProblem(
      request(app.getHttpServer()).get(cartPath).set('Cookie', owner.cookie),
      404,
      'cart_not_found',
    );
    expect(await fixture.cartRows(owner.id)).toEqual([]);
    const added = await add(owner, course.courseId).expect(201);
    expect(added.body).toEqual({
      data: {
        cartId: expect.any(String),
        items: [{ courseId: course.courseId, addedAt: expect.any(String) }],
      },
    });
    const listed = await request(app.getHttpServer())
      .get(cartPath)
      .set('Cookie', owner.cookie)
      .expect(200);
    expect(listed.body).toEqual(added.body);
    await expectProblem(add(owner, course.courseId), 409, 'cart_item_exists');
    await expectProblem(remove(other, course.courseId), 404, 'cart_not_found');
    expect(await fixture.cartRows(other.id)).toEqual([]);
    await add(other, otherCourse.courseId).expect(201);
    await expectProblem(remove(other, course.courseId), 404, 'cart_item_not_found');
    expect(
      (await request(app.getHttpServer()).get(cartPath).set('Cookie', owner.cookie).expect(200))
        .body,
    ).toEqual(added.body);

    const removed = await remove(owner, course.courseId).expect(204);
    expect(removed.text).toBe('');
    expect(removed.headers['content-type']).toBeUndefined();
    await expectProblem(remove(owner, course.courseId), 404, 'cart_item_not_found');
    const empty = await request(app.getHttpServer())
      .get(cartPath)
      .set('Cookie', owner.cookie)
      .expect(200);
    expect(empty.body).toEqual({ data: { cartId: added.body.data.cartId, items: [] } });
    expect(await fixture.memberIds(other.id)).toEqual([{ course_id: otherCourse.courseId }]);
  });

  it('applies real authentication, CSRF, UUID, DTO and idempotency-key validation before effects', async () => {
    const actor = await signIn(app);
    const courseId = randomUUID();
    const key = randomUUID();
    for (const operation of [
      request(app.getHttpServer()).get(cartPath),
      request(app.getHttpServer()).post(`${cartPath}/items`).send({ courseId }),
      request(app.getHttpServer()).delete(`${cartPath}/items/${courseId}`),
      request(app.getHttpServer())
        .post(`${cartPath}/reservations`)
        .set('Idempotency-Key', key)
        .send({}),
    ]) {
      await expectProblem(operation.set('Origin', origin), 401, 'AUTHENTICATION_REQUIRED');
    }
    await expectProblem(
      add(actor, courseId).set('Origin', 'https://untrusted.example.test'),
      403,
      'CSRF_INVALID',
    );
    for (const operation of [
      request(app.getHttpServer()).post(`${cartPath}/items`).send({ courseId }),
      request(app.getHttpServer()).delete(`${cartPath}/items/${courseId}`),
      request(app.getHttpServer())
        .post(`${cartPath}/reservations`)
        .set('Idempotency-Key', key)
        .send({}),
    ]) {
      await expectProblem(
        operation.set('Cookie', actor.cookie).set('Origin', origin),
        403,
        'CSRF_INVALID',
      );
    }
    await expectProblem(add(actor, 'invalid-course'), 400, 'REQUEST_INVALID');
    await expectProblem(remove(actor, 'invalid-course'), 400, 'REQUEST_INVALID');
    await expectProblem(
      authenticate(request(app.getHttpServer()).post(`${cartPath}/items`), actor).send({
        courseId,
        actorId: randomUUID(),
      }),
      400,
      'REQUEST_INVALID',
    );
    await expectProblem(reserve(actor, undefined), 400, 'REQUEST_INVALID');
    await expectProblem(reserve(actor, 'x'.repeat(129)), 400, 'REQUEST_INVALID');
    await expectProblem(reserve(actor, 'ä'), 400, 'REQUEST_INVALID');
    await expectProblem(
      authenticate(request(app.getHttpServer()).post(`${cartPath}/reservations`), actor)
        .set({ 'Idempotency-Key': ['first', 'second'] })
        .send({}),
      400,
      'REQUEST_INVALID',
    );
    await expectProblem(
      reserve(actor, key, { courseIds: [courseId], currencyCode: 'EUR', totalMinorUnits: 1 }),
      400,
      'REQUEST_INVALID',
    );
    expect(await fixture.cartRows(actor.id)).toEqual([]);
    expect(await fixture.receiptRows(actor.id)).toEqual([]);
  });

  it('freezes missing and empty Cart results and preserves both after membership is added', async () => {
    const actor = await signIn(app);
    const noCartKey = randomUUID();
    const emptyCartKey = randomUUID();
    const course = await fixture.publish(100);
    await expectProblem(reserve(actor, noCartKey), 404, 'cart_not_found');
    expect(await fixture.cartRows(actor.id)).toEqual([]);

    await add(actor, course.courseId).expect(201);
    await remove(actor, course.courseId).expect(204);
    await expectProblem(reserve(actor, emptyCartKey), 409, 'cart_empty');
    await fixture.fund(actor.id, 1000);
    await add(actor, course.courseId).expect(201);

    const receipts = await fixture.receiptRows(actor.id);
    const changedEffects = await fixture.businessState(actor.id);
    await expectProblem(
      fixture.whileCartLocked(actor.id, () => reserve(actor, noCartKey)),
      404,
      'cart_not_found',
    );
    await expectProblem(
      fixture.whileCartLocked(actor.id, () => reserve(actor, emptyCartKey)),
      409,
      'cart_empty',
    );
    expect(await fixture.receiptRows(actor.id)).toEqual(receipts);
    expect(await fixture.businessState(actor.id)).toEqual(changedEffects);
  });

  it.each([
    ['with zero JSON bytes', 'application/json', '', '{}'],
    ['encoded as form data', 'application/x-www-form-urlencoded', '&', '{}'],
    ['containing only a UTF-8 BOM', 'application/json', utf8Bom, `${utf8Bom}{}`],
  ] as const)(
    'rejects a reserve body %s before admitting a receipt',
    async (_, contentType, body, validBody) => {
      const actor = await signIn(app);
      const course = await fixture.publish(250);
      await fixture.fund(actor.id, 1000);
      await add(actor, course.courseId).expect(201);
      const key = randomUUID();
      const effects = await fixture.businessState(actor.id);
      await expectProblem(rawReserve(actor, key, contentType, body), 400, 'REQUEST_INVALID');
      expect(await fixture.businessState(actor.id)).toEqual(effects);
      expect(await fixture.receiptRows(actor.id)).toEqual([]);
      expect(now).not.toHaveBeenCalled();

      const valid = await rawReserve(actor, key, 'application/json', validBody).expect(201);
      await fixture.expectReservedGraph(actor.id, valid, 1, 750, 250);
    },
  );

  it.each(['constructor', '__proto__'] as const)(
    'rejects a raw Add JSON body with the unknown %s property before creating a Cart',
    async (unknownKey) => {
      const actor = await signIn(app);
      const { courseId } = await fixture.publish(250);
      const effects = await fixture.businessState(actor.id);
      const wireBody = `{"courseId":"${courseId}","${unknownKey}":{}}`;
      await expectProblem(
        authenticate(request(app.getHttpServer()).post(`${cartPath}/items`), actor)
          .set('Content-Type', 'application/json')
          .send(wireBody),
        400,
        'REQUEST_INVALID',
      );
      expect(await fixture.businessState(actor.id)).toEqual(effects);
      const valid = await add(actor, courseId).expect(201);
      expect(valid.body).toEqual({
        data: { cartId: expect.any(String), items: [{ courseId, addedAt: expect.any(String) }] },
      });
    },
  );

  it.each(['capturedAt', 'releasedAt', 'expiredAt'] as const)(
    'rejects a frozen reserve success containing a non-null %s timestamp',
    async (terminalTimestamp) => {
      const actor = await signIn(app);
      const course = await fixture.publish(250);
      await fixture.fund(actor.id, 1000);
      await add(actor, course.courseId).expect(201);
      const key = randomUUID();
      const reserved = await reserve(actor, key).expect(201);
      const replay = await reserve(actor, key).expect(201);
      expect(replay.body).toEqual(reserved.body);
      const [receipt] = await fixture.receiptRows(actor.id);
      if (receipt === undefined) throw new Error('Expected persisted reserve success.');
      await fixture.injectFrozenReserveTerminalTimestamp(
        receipt.id,
        terminalTimestamp,
        advancedInstant,
      );
      const receipts = await fixture.receiptRows(actor.id);
      const effects = await fixture.businessState(actor.id);
      now.mockClear().mockReturnValue(advancedInstant);

      const invalid = await expectProblem(
        fixture.whileCartLocked(actor.id, () => reserve(actor, key)),
        500,
        'INTERNAL_ERROR',
      );
      expect(invalid.text).not.toContain(advancedInstant);
      expect(await fixture.receiptRows(actor.id)).toEqual(receipts);
      expect(await fixture.businessState(actor.id)).toEqual(effects);
      expect(now).not.toHaveBeenCalled();
    },
  );

  it('reserves every locked item including a zero-price snapshot and replays the exact result', async () => {
    const owner = await signIn(app);
    const other = await signIn(app);
    const paid = await fixture.publish(700);
    const free = await fixture.publish(0);
    await fixture.fund(owner.id, 1000);
    const sorted = [paid, free].sort((left, right) => left.courseId.localeCompare(right.courseId));
    for (const course of sorted.slice().reverse()) await add(owner, course.courseId).expect(201);
    const [originalCart] = await fixture.cartRows(owner.id);
    const key = `accepted,${'k'.repeat(119)}`;
    const reserved = await reserve(owner, key).expect(201);
    const expiration = new Date(Date.parse(businessInstant) + reserveDurationMs).toISOString();
    expect(now).toHaveBeenCalledTimes(1);
    const expectedItems = sorted.map(({ price, courseId, courseRevisionId }) => ({
      courseId,
      courseRevisionId,
      currencyCode: 'USD',
      quantity: 1,
      unitPriceMinorUnits: price,
      lineTotalMinorUnits: price,
    }));
    const expected = {
      orderId: expect.any(String),
      reservationId: expect.any(String),
      status: 'RESERVED',
      currencyCode: 'USD',
      totalMinorUnits: 700,
      expiresAt: expiration,
      items: expectedItems,
    };
    expect(reserved.body).toEqual({ data: expected });
    const [cleared] = await fixture.cartRows(owner.id);
    expect(cleared).toEqual({ id: originalCart?.id, version: (originalCart?.version ?? 0) + 1 });
    expect(await fixture.memberIds(owner.id)).toEqual([]);
    const stored = await fixture.receiptRows(owner.id);
    expect(stored).toEqual([
      expect.objectContaining({
        operation: 'RESERVE',
        state: 'COMPLETED',
        request_fingerprint: canonicalHash(owner.id),
      }),
    ]);
    await fixture.expectReservedGraph(owner.id, reserved, expectedItems.length, 300, 700);

    await fixture.changeCatalogPointer(paid.courseId);
    await add(owner, (await fixture.publish(125)).courseId).expect(201);
    const effects = await fixture.businessState(owner.id);
    now.mockClear().mockReturnValue(advancedInstant);
    const replay = await fixture.whileCartLocked(owner.id, () => reserve(owner, key));
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(reserved.body);
    expect(now).not.toHaveBeenCalled();
    expect(await fixture.receiptRows(owner.id)).toEqual(stored);
    expect(await fixture.businessState(owner.id)).toEqual(effects);
    await expectProblem(reserve(other, key), 404, 'cart_not_found');
    expect(await fixture.receiptRows(other.id)).toEqual([
      expect.objectContaining({ state: 'COMPLETED', request_fingerprint: canonicalHash(other.id) }),
    ]);
  });

  it.each([
    ['missing course', 404, 'order_course_not_found'],
    ['unpublished course', 409, 'course_not_purchasable'],
    ['unlisted course', 409, 'course_not_purchasable'],
    ['restricted course', 409, 'course_not_purchasable'],
    ['corrupt Catalog snapshot', 409, 'catalog_snapshot_unavailable'],
    ['missing account', 409, 'funding_account_unavailable'],
    ['account currency mismatch', 409, 'currency_mismatch'],
    ['server currency mismatch despite matching account', 409, 'currency_mismatch'],
    ['mixed Catalog currencies', 409, 'currency_mismatch'],
    ['insufficient funds', 409, 'insufficient_funds'],
    ['order total overflow', 409, 'order_total_out_of_range'],
  ] as const)(
    'freezes %s safely and replays it after the Cart changes',
    async (fault, status, code) => {
      const actor = await signIn(app);
      const first =
        fault === 'server currency mismatch despite matching account'
          ? await fixture.publishEuro(50)
          : await fixture.publish(fault === 'order total overflow' ? postgresIntegerMax : 50);
      await add(actor, first.courseId).expect(201);
      if (fault !== 'missing account') {
        const accountCurrency =
          fault === 'account currency mismatch' ||
          fault === 'server currency mismatch despite matching account'
            ? 'EUR'
            : 'USD';
        await fixture.fund(actor.id, fault === 'insufficient funds' ? 49 : 1000, accountCurrency);
      }
      if (fault === 'missing course')
        await fixture.replaceWithMissingCourse(actor.id, first.courseId);
      if (fault === 'unpublished course') await fixture.changeCatalogPointer(first.courseId);
      if (fault === 'unlisted course') await fixture.changeVisibility(first, false);
      if (fault === 'restricted course') await fixture.changeVisibility(first, true);
      if (fault === 'corrupt Catalog snapshot') {
        await dataSource.query(
          `DELETE FROM "${schemaName}".catalog_course_public_visibility_states WHERE course_id = $1`,
          [first.courseId],
        );
      }
      if (fault === 'mixed Catalog currencies' || fault === 'order total overflow') {
        const second =
          fault === 'mixed Catalog currencies'
            ? await fixture.publishEuro(1)
            : await fixture.publish(1);
        await add(actor, second.courseId).expect(201);
      }
      const effects = await fixture.businessState(actor.id);
      const key = randomUUID();
      const firstRequestId = randomUUID();
      const firstResponse = await expectProblem(
        reserve(actor, key).set('X-Request-Id', firstRequestId),
        status,
        code,
      );
      expect(firstResponse.body.requestId).toBe(firstRequestId);
      expect(await fixture.businessState(actor.id)).toEqual(effects);
      const stored = await fixture.receiptRows(actor.id);
      expect(stored).toEqual([
        expect.objectContaining({
          operation: 'RESERVE',
          state: 'COMPLETED',
          request_fingerprint: canonicalHash(actor.id),
        }),
      ]);
      expect(JSON.parse(stored[0]?.frozen_payload_json ?? 'null')).toEqual({
        kind: 'RESERVE_PROBLEM',
        status,
        code,
      });

      for (const { course_id } of await fixture.memberIds(actor.id)) {
        await remove(actor, course_id).expect(204);
      }
      const changedEffects = await fixture.businessState(actor.id);
      const replayRequestId = randomUUID();
      now.mockClear().mockReturnValue(advancedInstant);
      const replay = await fixture.whileCartLocked(actor.id, () =>
        reserve(actor, key).set('X-Request-Id', replayRequestId),
      );
      expect(replay.status).toBe(status);
      expect(replay.type).toBe('application/problem+json');
      expect(replay.body).toEqual({
        ...firstResponse.body,
        requestId: replayRequestId,
      });
      expect(now).not.toHaveBeenCalled();
      expect(await fixture.receiptRows(actor.id)).toEqual(stored);
      expect(await fixture.businessState(actor.id)).toEqual(changedEffects);
    },
  );

  it.each([
    ['different operation', 409, 'idempotency_key_conflict'],
    ['different fingerprint', 409, 'idempotency_key_conflict'],
    ['busy', 409, 'idempotency_key_busy'],
    ['corrupt', 500, 'INTERNAL_ERROR'],
  ] as const)(
    'leaves the seeded %s receipt and business rows untouched',
    async (kind, status, code) => {
      const actor = await signIn(app);
      await fixture.fund(actor.id, 1000);
      await add(actor, (await fixture.publish(400)).courseId).expect(201);
      const key = randomUUID();
      const marker = 'synthetic-private-frozen-receipt-marker';
      await fixture.seedReceipt(actor.id, key, kind, marker);
      const original = await fixture.receiptRows(actor.id);
      const effects = await fixture.businessState(actor.id);
      const response = await fixture.whileCartLocked(actor.id, () => reserve(actor, key));
      await expectProblem(Promise.resolve(response), status, code);
      expect(response.text).not.toContain(marker);
      expect(await fixture.receiptRows(actor.id)).toEqual(original);
      expect(await fixture.businessState(actor.id)).toEqual(effects);
    },
  );

  it('rolls back a new receipt when Catalog is unavailable and permits retry after recovery', async () => {
    const actor = await signIn(app);
    await fixture.fund(actor.id, 1000);
    await add(actor, (await fixture.publish(250)).courseId).expect(201);
    const effects = await fixture.businessState(actor.id);
    const key = randomUUID();
    const visibility = 'catalog_course_public_visibility_states';
    const faulted = `${visibility}_faulted`;
    await dataSource.query(`ALTER TABLE "${schemaName}".${visibility} RENAME TO ${faulted}`);
    try {
      const response = await expectProblem(reserve(actor, key), 500, 'INTERNAL_ERROR');
      expect(response.text).not.toContain(faulted);
      expect(await fixture.receiptRows(actor.id)).toEqual([]);
      expect(await fixture.businessState(actor.id)).toEqual(effects);
    } finally {
      await dataSource.query(`ALTER TABLE "${schemaName}".${faulted} RENAME TO ${visibility}`);
    }
    const retried = await reserve(actor, key).expect(201);
    await fixture.expectReservedGraph(actor.id, retried, 1, 750, 250);
  });

  it('rolls back a fresh reserve without server currency and accepts retry after configuration is restored', async () => {
    const actor = await signIn(app);
    await fixture.fund(actor.id, 1000);
    await add(actor, (await fixture.publish(250)).courseId).expect(201);
    const effects = await fixture.businessState(actor.id);
    const key = randomUUID();
    delete process.env.COMMERCE_CURRENCY_CODE;
    try {
      await expectProblem(reserve(actor, key), 500, 'INTERNAL_ERROR');
      expect(await fixture.receiptRows(actor.id)).toEqual([]);
      expect(await fixture.businessState(actor.id)).toEqual(effects);
      expect(now).not.toHaveBeenCalled();
    } finally {
      process.env.COMMERCE_CURRENCY_CODE = 'USD';
    }
    const retried = await reserve(actor, key).expect(201);
    await fixture.expectReservedGraph(actor.id, retried, 1, 750, 250);
  });

  it('rolls back the receipt, hold and order graph after a late failed Cart clear', async () => {
    const actor = await signIn(app);
    await fixture.fund(actor.id, 1000);
    await add(actor, (await fixture.publish(250)).courseId).expect(201);
    const effects = await fixture.businessState(actor.id);
    const key = randomUUID();
    const qualified = `"${schemaName}".commerce_cart_items`;
    await dataSource.query(
      `CREATE FUNCTION "${schemaName}".test_fail_cart_clear() RETURNS trigger
       LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic late clear failure'; END; $$`,
    );
    await dataSource.query(
      `CREATE TRIGGER test_fail_cart_clear BEFORE DELETE ON ${qualified}
       FOR EACH ROW EXECUTE FUNCTION "${schemaName}".test_fail_cart_clear()`,
    );
    try {
      const response = await expectProblem(reserve(actor, key), 500, 'INTERNAL_ERROR');
      expect(response.text).not.toContain('synthetic late clear failure');
      expect(await fixture.receiptRows(actor.id)).toEqual([]);
      expect(await fixture.businessState(actor.id)).toEqual(effects);
    } finally {
      await dataSource.query(`DROP TRIGGER test_fail_cart_clear ON ${qualified}`);
    }
    const retried = await reserve(actor, key).expect(201);
    await fixture.expectReservedGraph(actor.id, retried, 1, 750, 250);
  });

  it.each(['reserve', 'same-key reserve', 'add', 'remove'] as const)(
    'serializes competing %s against reserve and preserves the committed winner',
    async (competitor: CartCompetitor) => {
      const actor = await signIn(app);
      const initial = await fixture.publish(700);
      const later = await fixture.publish(400);
      await fixture.fund(actor.id, 1000);
      await add(actor, initial.courseId).expect(201);
      const firstKey = randomUUID();
      const secondKey = competitor === 'same-key reserve' ? firstKey : randomUUID();
      const blocker = dataSource.createQueryRunner();
      let reserving: Promise<Response> | undefined;
      let competing: Promise<Response> | undefined;
      try {
        await blocker.connect();
        await blocker.startTransaction();
        await blocker.query(
          `SELECT id FROM "${schemaName}".catalog_courses WHERE id = $1 FOR UPDATE`,
          [initial.courseId],
        );
        reserving = reserve(actor, firstKey).then((response) => response);
        const reservePid = await fixture.awaitBlocked(await backendPid(blocker), 'catalog_courses');
        expect(now).not.toHaveBeenCalled();
        competing = competingOperation(
          competitor,
          actor,
          initial.courseId,
          later.courseId,
          secondKey,
        ).then((response) => response);
        await fixture.awaitBlocked(
          reservePid,
          competitor === 'same-key reserve' ? 'commerce_receipts' : 'commerce_carts',
        );
      } finally {
        try {
          if (blocker.isTransactionActive) await blocker.rollbackTransaction();
        } finally {
          await blocker.release();
          await Promise.allSettled([reserving, competing]);
        }
      }
      const first = await reserving;
      const second = await competing;
      if (first === undefined || second === undefined)
        throw new Error('Expected both HTTP responses.');
      expect(first.status).toBe(201);
      expect(first.body.data.items).toEqual([
        expect.objectContaining({ courseId: initial.courseId }),
      ]);
      if (competitor === 'reserve') {
        await expectProblem(Promise.resolve(second), 409, 'cart_empty');
        expect(await fixture.receiptRows(actor.id)).toHaveLength(2);
      }
      if (competitor === 'same-key reserve') {
        expect(second.status).toBe(201);
        expect(second.body).toEqual(first.body);
        expect(await fixture.receiptRows(actor.id)).toHaveLength(1);
        expect(now).toHaveBeenCalledTimes(1);
      }
      if (competitor === 'remove') {
        await expectProblem(Promise.resolve(second), 404, 'cart_item_not_found');
      }
      if (competitor === 'add') {
        expect(second.status).toBe(201);
        expect(second.body.data.items).toEqual([
          { courseId: later.courseId, addedAt: expect.any(String) },
        ]);
      }
      expect(await fixture.memberIds(actor.id)).toEqual(
        competitor === 'add' ? [{ course_id: later.courseId }] : [],
      );
      await fixture.expectReservedGraph(actor.id, first, 1, 300, 700);
    },
  );

  function add(actor: ActorSession, courseId: string): Test {
    return authenticate(request(app.getHttpServer()).post(`${cartPath}/items`), actor).send({
      courseId,
    });
  }

  function remove(actor: ActorSession, courseId: string): Test {
    return authenticate(
      request(app.getHttpServer()).delete(`${cartPath}/items/${courseId}`),
      actor,
    );
  }

  function reserve(
    actor: ActorSession,
    key: string | undefined,
    body: Record<string, unknown> = {},
  ): Test {
    const operation = authenticate(
      request(app.getHttpServer()).post(`${cartPath}/reservations`),
      actor,
    ).send(body);
    if (key !== undefined) operation.set('Idempotency-Key', key);
    return operation;
  }

  function rawReserve(actor: ActorSession, key: string, contentType: string, body: string): Test {
    return authenticate(request(app.getHttpServer()).post(`${cartPath}/reservations`), actor)
      .set('Idempotency-Key', key)
      .set('Content-Type', contentType)
      .set('Content-Length', String(Buffer.byteLength(body)))
      .send(body);
  }

  function competingOperation(
    operation: CartCompetitor,
    actor: ActorSession,
    initialCourseId: string,
    addedCourseId: string,
    key: string,
  ): Test {
    if (operation === 'add') return add(actor, addedCourseId);
    if (operation === 'remove') return remove(actor, initialCourseId);
    return reserve(actor, key);
  }
});

function authenticate(operation: Test, actor: ActorSession): Test {
  return operation
    .set('Cookie', actor.cookie)
    .set('Origin', origin)
    .set('X-CSRF-Token', actor.csrfToken);
}

async function expectProblem(
  operation: PromiseLike<Response>,
  status: number,
  code: string,
): Promise<Response> {
  const response = await operation;
  expect(response.status).toBe(status);
  expect(response.type).toBe('application/problem+json');
  expect(response.body).toMatchObject({
    type: 'about:blank',
    title: expect.any(String),
    status,
    code,
    detail: expect.any(String),
    requestId: expect.any(String),
  });
  return response;
}

async function signIn(app: INestApplication): Promise<ActorSession> {
  const email = `cart-${randomUUID()}@example.test`;
  const password = 'literal valid password';
  const registration = await request(app.getHttpServer()).get(`${authPath}/csrf`).expect(200);
  await request(app.getHttpServer())
    .post(`${authPath}/register`)
    .set('Origin', origin)
    .set('Cookie', cookie(registration))
    .set('X-CSRF-Token', csrf(registration))
    .send({ email, password })
    .expect(201);
  const preLogin = await request(app.getHttpServer()).get(`${authPath}/csrf`).expect(200);
  const login = await request(app.getHttpServer())
    .post(`${authPath}/login`)
    .set('Origin', origin)
    .set('Cookie', cookie(preLogin))
    .set('X-CSRF-Token', csrf(preLogin))
    .send({ email, password })
    .expect(200);
  const session = cookie(login);
  const identity = await request(app.getHttpServer())
    .get(`${authPath}/me`)
    .set('Cookie', session)
    .expect(200);
  const id: unknown = identity.body?.data?.id;
  if (typeof id !== 'string') throw new Error('Expected authenticated actor ID.');
  const token = await request(app.getHttpServer())
    .get(`${authPath}/csrf`)
    .set('Cookie', session)
    .expect(200);
  return { id, cookie: session, csrfToken: csrf(token) };
}

function cookie(response: Response): string {
  const headers: unknown = response.headers['set-cookie'];
  if (!Array.isArray(headers) || typeof headers[0] !== 'string') {
    throw new Error('Expected session cookie header.');
  }
  const [value] = headers[0].split(';');
  if (!value?.startsWith('__Host-session=')) throw new Error('Expected session cookie.');
  return value;
}

function csrf(response: Response): string {
  const value: unknown = response.body?.data?.csrfToken;
  if (typeof value !== 'string') throw new Error('Expected CSRF token.');
  return value;
}
