import { randomBytes, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

import type { INestApplication } from '@nestjs/common';
import { Test as NestTest } from '@nestjs/testing';
import request, { type Response, type Test } from 'supertest';
import type { DataSource, QueryRunner } from 'typeorm';

import { AppModule } from '../../src/app.module';
import { ApplicationOptions, configureApplication } from '../../src/main';
import { COMMERCE_RESERVE_CLOCK } from '../../src/modules/commerce/application/contracts/reserve-current-cart.contracts';
import { createIdentityDataSource } from '../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import { allocateLoopbackPort, backendPid } from '../fixtures/catalog-publication-lock.fixture';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  type IsolatedPostgresRun,
  startIsolatedPostgres,
} from '../support/isolated-postgres-harness';
import { CurrentCartDatabase } from './commerce-current-cart.fixture';

export const origin = 'http://localhost:4200';
const cartPath = '/api/v1/carts/current';
const authPath = '/api/v1/auth';

export interface ActorSession {
  readonly id: string;
  readonly cookie: string;
  readonly csrfToken: string;
}

export type TerminalOperation = 'capture' | 'release';

export interface WorkflowGraph {
  readonly origin_receipt_id: string;
  readonly order_status: string;
  readonly order_version: number;
  readonly attempt_state: string;
  readonly attempt_version: number;
  readonly reservation_state: string;
  readonly reservation_version: number;
  readonly account_id: string;
  readonly account_version: number;
  readonly available: number;
  readonly held: number;
  readonly captured: number;
  readonly captured_at: Date | null;
  readonly released_at: Date | null;
  readonly expired_at: Date | null;
  readonly attempt_captured_at: Date | null;
  readonly attempt_released_at: Date | null;
  readonly attempt_expired_at: Date | null;
  readonly enrollments: readonly EnrollmentEvidence[];
  readonly outbox: readonly OutboxEvidence[];
  readonly deliveries: number;
}

interface EnrollmentEvidence {
  readonly captured_at: string;
}

interface OutboxEvidence {
  readonly id: string;
  readonly payload_json: string;
  readonly state: string;
}

export interface TerminalReceiptRow {
  readonly id: string;
  readonly idempotency_key: string;
  readonly operation: string;
  readonly state: string;
  readonly frozen_payload_json: string;
  readonly version: number;
}

type LockTable = 'commerce_funding_accounts' | 'commerce_receipts';

export class TerminalDatabase {
  public readonly currentCart: CurrentCartDatabase;
  private readonly prior = new Map<string, string | undefined>();

  private constructor(
    public readonly source: DataSource,
    private readonly run: IsolatedPostgresRun,
  ) {
    this.currentCart = new CurrentCartDatabase(source, this.schemaName);
  }

  public static async start(): Promise<TerminalDatabase> {
    const plan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(
        randomBytes(32).toString('hex'),
        await allocateLoopbackPort(),
      ),
    );
    const run = await startIsolatedPostgres(plan);
    const source = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    try {
      await run.migrate({ createDataSource: createIdentityDataSource });
      await source.initialize();
      return new TerminalDatabase(source, run);
    } catch (error) {
      await run.cleanup();
      throw error;
    }
  }

  public get schemaName(): string {
    return this.run.plan.schemaName;
  }

  public async startApplication(now: () => string): Promise<INestApplication> {
    const { plan } = this.run;
    const database = createIsolatedPostgresDatabaseOptions(plan);
    for (const [key, value] of Object.entries({
      NODE_ENV: 'test',
      CORS_ALLOWED_ORIGINS: origin,
      IDENTITY_THROTTLE_HMAC_SECRET: randomBytes(32).toString('base64url'),
      COMMERCE_CURRENCY_CODE: 'USD',
      DATABASE_HOST: database.host,
      DATABASE_PORT: String(database.port),
      DATABASE_USERNAME: database.username,
      DATABASE_PASSWORD: database.password,
      DATABASE_NAME: database.database,
      DATABASE_SCHEMA: database.schema,
    })) {
      if (!this.prior.has(key)) this.prior.set(key, process.env[key]);
      process.env[key] = value;
    }
    const composition = await NestTest.createTestingModule({ imports: [AppModule] })
      .overrideProvider(COMMERCE_RESERVE_CLOCK)
      .useValue({ now })
      .compile();
    const app = composition.createNestApplication({ logger: false });
    try {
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
      return app;
    } catch (error) {
      await app.close();
      throw error;
    }
  }

  public async stop(): Promise<void> {
    try {
      await this.source.destroy();
    } finally {
      try {
        await this.run.cleanup();
      } finally {
        for (const [key, value] of this.prior) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    }
  }

  public async withFreshObserver<Result>(
    operation: (runner: QueryRunner) => Promise<Result>,
  ): Promise<Result> {
    const source = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(this.run.plan));
    await source.initialize();
    const runner = source.createQueryRunner();
    try {
      await runner.connect();
      return await operation(runner);
    } finally {
      try {
        await runner.release();
      } finally {
        await source.destroy();
      }
    }
  }

  public async graph(orderId: string): Promise<WorkflowGraph> {
    const schema = `"${this.schemaName}"`;
    const [row] = await this.withFreshObserver(async (observer) => {
      // JSON aggregation renders timestamptz using this disposable observer session's zone.
      await observer.query("SET TIME ZONE 'Asia/Kathmandu'");
      return observer.manager.query<WorkflowGraph[]>(
        `SELECT o.status AS order_status, o.version AS order_version,
                a.state AS attempt_state, a.version AS attempt_version,
                a.captured_at AS attempt_captured_at, a.released_at AS attempt_released_at,
                a.expired_at AS attempt_expired_at,
                r.state AS reservation_state, r.version AS reservation_version,
                r.origin_receipt_id, r.captured_at, r.released_at, r.expired_at,
                f.id AS account_id, f.version AS account_version,
                f.available_minor_units AS available, f.held_minor_units AS held,
                f.captured_minor_units AS captured,
                (SELECT COALESCE(jsonb_agg(e ORDER BY e.acquisition_id), '[]'::jsonb)
                   FROM ${schema}.learning_enrollments e WHERE e.captured_order_id = o.id) AS enrollments,
                (SELECT COALESCE(jsonb_agg(x ORDER BY x.id), '[]'::jsonb)
                   FROM ${schema}.commerce_outbox_events x WHERE x.order_id = o.id) AS outbox,
                (SELECT count(*)::int FROM ${schema}.synthetic_notification_deliveries d
                   JOIN ${schema}.commerce_outbox_events x ON x.id = d.outbox_event_id
                   WHERE x.order_id = o.id) AS deliveries
         FROM ${schema}.commerce_orders o
         JOIN ${schema}.commerce_settlement_attempts a ON a.order_id = o.id
         JOIN ${schema}.commerce_attempt_reservations r ON r.attempt_id = a.id
         JOIN ${schema}.commerce_funding_accounts f ON f.id = r.account_id
         WHERE o.id = $1`,
        [orderId],
      );
    });
    if (row === undefined) throw new Error(`Expected complete durable order graph for ${orderId}.`);
    return row;
  }

  public receipts(actorId: string): Promise<TerminalReceiptRow[]> {
    return this.withFreshObserver((observer) =>
      observer.manager.query<TerminalReceiptRow[]>(
        `SELECT * FROM "${this.schemaName}".commerce_receipts WHERE actor_id = $1 ORDER BY id`,
        [actorId],
      ),
    );
  }

  public async withBlocker<Result>(
    table: LockTable,
    id: string,
    operation: (runner: QueryRunner, pid: number) => Promise<Result>,
  ): Promise<Result> {
    const runner = this.source.createQueryRunner();
    try {
      await runner.connect();
      await runner.startTransaction('READ COMMITTED');
      await expect(
        runner.query(`SELECT id FROM "${this.schemaName}".${table} WHERE id = $1 FOR UPDATE`, [id]),
      ).resolves.toEqual([{ id }]);
      return await operation(runner, await backendPid(runner));
    } finally {
      try {
        if (runner.isTransactionActive) await runner.rollbackTransaction();
      } finally {
        await runner.release();
      }
    }
  }

  public awaitWaiter(
    blockers: number[],
    table: LockTable,
    exclude: number[] = [],
  ): Promise<number> {
    return this.withFreshObserver(async (observer) => {
      const observerPid = await backendPid(observer);
      const deadline = Date.now() + 7000;
      while (Date.now() < deadline) {
        const [row] = await observer.manager.query<{ pid: number }[]>(
          `SELECT pid FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'
             AND pg_blocking_pids(pid) && $1::int[] AND query ILIKE $2
             AND NOT(pid = ANY($3::int[]))`,
          [blockers, `%${table}%`, [...exclude, observerPid, ...blockers]],
        );
        if (row !== undefined) {
          process.stdout.write(
            `BCM-003 lock ${table} waiter=${row.pid} blockers=${blockers.join(',')} observer=${observerPid}\n`,
          );
          return row.pid;
        }
        await delay(25);
      }
      throw new Error(
        `No distinct PostgreSQL waiter reached ${table} behind ${blockers.join(',')}.`,
      );
    });
  }
}

export function authenticate(operation: Test, actor: ActorSession): Test {
  return operation
    .set('Cookie', actor.cookie)
    .set('Origin', origin)
    .set('X-CSRF-Token', actor.csrfToken);
}

export function addCourse(app: INestApplication, actor: ActorSession, courseId: string): Test {
  return authenticate(request(app.getHttpServer()).post(`${cartPath}/items`), actor).send({
    courseId,
  });
}

export function reserveCurrentCart(
  app: INestApplication,
  actor: ActorSession,
  key: string = randomUUID(),
): Test {
  return authenticate(request(app.getHttpServer()).post(`${cartPath}/reservations`), actor)
    .set('Idempotency-Key', key)
    .send({});
}

export function postTerminal(
  app: INestApplication,
  actor: ActorSession,
  orderId: string,
  operation: TerminalOperation,
  key: string = randomUUID(),
): Test {
  return authenticate(
    request(app.getHttpServer()).post(`/api/v1/orders/${orderId}/${operation}`),
    actor,
  )
    .set('Idempotency-Key', key)
    .send({})
    .timeout({ deadline: 15_000 });
}

export async function signIn(app: INestApplication): Promise<ActorSession> {
  const email = `terminal-${randomUUID()}@example.test`;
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
