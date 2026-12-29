import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { DataSource, QueryRunner } from 'typeorm';
import { createIdentityDataSource } from '../../../src/modules/identity/infrastructure/persistence/composition/identity-database-options';
import { IdentityMediaStartGrantReaderFactory } from '../../../src/modules/identity/infrastructure/persistence/typeorm-identity-media-start-grant-reader.factory';
import { TypeOrmUserRepository } from '../../../src/modules/identity/infrastructure/persistence/repositories/typeorm-user.repository';
import { TypeOrmAccessCapabilityRepository } from '../../../src/modules/identity/infrastructure/persistence/repositories/typeorm-access-capability.repository';
import {
  createIsolatedPostgresDatabaseOptions,
  createIsolatedPostgresEnvironment,
  createIsolatedPostgresPlan,
  IsolatedPostgresPlan,
  startIsolatedPostgres,
} from '../../support/isolated-postgres-harness';

describe('MDI-004 Identity START grant', () => {
  let first: DataSource;
  let second: DataSource;
  let plan: IsolatedPostgresPlan;
  let cleanup: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    plan = createIsolatedPostgresPlan(
      createIsolatedPostgresEnvironment(randomBytes(32).toString('hex'), await loopbackPort()),
    );
    const run = await startIsolatedPostgres(plan);
    cleanup = () => run.cleanup();
    first = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    second = createIdentityDataSource(createIsolatedPostgresDatabaseOptions(plan));
    await first.initialize();
    await first.query(`CREATE SCHEMA "${plan.schemaName}"`);
    await first.runMigrations();
    await second.initialize();
  });
  afterAll(async () => {
    const results = await Promise.allSettled([
      second?.isInitialized ? second.destroy() : Promise.resolve(),
      first?.isInitialized ? first.destroy() : Promise.resolve(),
    ]);
    await cleanup?.();
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  });

  it('control: an absent grant read without the User lock permits a stale decision', async () => {
    const user = await insertUser(first, plan);
    const reader = first.createQueryRunner();
    const writer = second.createQueryRunner();
    await reader.connect();
    await writer.connect();
    try {
      await reader.startTransaction();
      await writer.startTransaction();
      expect(
        await new TypeOrmAccessCapabilityRepository(reader.manager).findActiveLocked(
          user,
          'instructor',
        ),
      ).toBeNull();
      await new TypeOrmUserRepository(writer.manager).findLockedByIds([user]);
      await writer.query(
        `INSERT INTO "${plan.schemaName}".identity_access_capabilities (user_id, capability, active) VALUES ($1, 'instructor', true)`,
        [user],
      );
      await writer.commitTransaction();
      expect(
        await new TypeOrmAccessCapabilityRepository(reader.manager).findActiveLocked(
          user,
          'instructor',
        ),
      ).not.toBeNull();
      await reader.rollbackTransaction();
    } finally {
      await close(reader);
      await close(writer);
    }
  });

  it('uses the supplied active manager and denies missing, absent and revoked grants', async () => {
    const user = await insertUser(first, plan);
    const runner = first.createQueryRunner();
    await runner.connect();
    try {
      expect(() => new IdentityMediaStartGrantReaderFactory().forManager(runner.manager)).toThrow(
        'Identity Media START grant read requires an active transaction manager.',
      );
      await runner.startTransaction();
      const reader = new IdentityMediaStartGrantReaderFactory().forManager(runner.manager);
      expect(await reader.lockAndReadCurrentInstructorGrant(randomUUID())).toEqual({
        kind: 'DENIED',
      });
      expect(await reader.lockAndReadCurrentInstructorGrant(user)).toEqual({ kind: 'DENIED' });
      await runner.query(
        `INSERT INTO "${plan.schemaName}".identity_access_capabilities (user_id, capability, active) VALUES ($1, 'instructor', true)`,
        [user],
      );
      expect(await reader.lockAndReadCurrentInstructorGrant(user)).toEqual({ kind: 'GRANTED' });
      await runner.rollbackTransaction();
      expect(await activeGrantCount(first, plan, user)).toBe(0);
      await runner.startTransaction();
      await runner.query(
        `INSERT INTO "${plan.schemaName}".identity_access_capabilities (user_id, capability, active) VALUES ($1, 'instructor', false)`,
        [user],
      );
      expect(
        await new IdentityMediaStartGrantReaderFactory()
          .forManager(runner.manager)
          .lockAndReadCurrentInstructorGrant(user),
      ).toEqual({ kind: 'DENIED' });
      await runner.rollbackTransaction();
      expect(await activeGrantCount(first, plan, user)).toBe(0);
    } finally {
      await close(runner);
    }
  });

  it.each([
    ['grant', 'writer-first', 'GRANTED'],
    ['grant', 'reader-first', 'DENIED'],
    ['revoke', 'writer-first', 'DENIED'],
    ['revoke', 'reader-first', 'GRANTED'],
  ] as const)('serializes %s and reader in %s order', async (action, order, expected) => {
    const user = await insertUser(first, plan);
    if (action === 'revoke')
      await first.query(
        `INSERT INTO "${plan.schemaName}".identity_access_capabilities (user_id, capability, active) VALUES ($1, 'instructor', true)`,
        [user],
      );
    const readerRunner = first.createQueryRunner();
    const writerRunner = second.createQueryRunner();
    await readerRunner.connect();
    await writerRunner.connect();
    let pending: Promise<unknown> | undefined;
    try {
      await readerRunner.startTransaction();
      await writerRunner.startTransaction();
      const readerPid = await backendPid(readerRunner);
      const writerPid = await backendPid(writerRunner);
      const read = () =>
        new IdentityMediaStartGrantReaderFactory()
          .forManager(readerRunner.manager)
          .lockAndReadCurrentInstructorGrant(user);
      const write = async () => {
        await new TypeOrmUserRepository(writerRunner.manager).findLockedByIds([user]);
        await new TypeOrmAccessCapabilityRepository(writerRunner.manager).applyTransition({
          userId: user,
          capability: 'instructor',
          action,
          beforeActive: action === 'revoke',
          afterActive: action === 'grant',
        });
      };
      if (order === 'writer-first') {
        await write();
        pending = read();
        void pending.catch(() => undefined);
        await waitForBlocked(first, readerPid, writerPid);
        await writerRunner.commitTransaction();
        expect(await pending).toEqual({ kind: expected });
        await readerRunner.commitTransaction();
      } else {
        expect(await read()).toEqual({ kind: expected });
        pending = write();
        void pending.catch(() => undefined);
        await waitForBlocked(first, writerPid, readerPid);
        await readerRunner.commitTransaction();
        await pending;
        await writerRunner.commitTransaction();
      }
      expect(await activeGrantCount(first, plan, user)).toBe(action === 'grant' ? 1 : 0);
    } finally {
      const holder = order === 'writer-first' ? writerRunner : readerRunner;
      const waiter = order === 'writer-first' ? readerRunner : writerRunner;
      if (holder.isTransactionActive) await holder.rollbackTransaction();
      await pending?.catch(() => undefined);
      await close(waiter);
      await close(holder);
    }
  });
});

async function backendPid(runner: QueryRunner): Promise<number> {
  const rows: { pid: number }[] = await runner.query('SELECT pg_backend_pid() AS pid');
  const row = rows[0];
  if (row === undefined) throw new Error('Missing backend PID');
  return row.pid;
}
async function waitForBlocked(observer: DataSource, waiter: number, holder: number): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const rows: { blockers: number[]; wait_event_type: string | null; query: string }[] =
      await observer.query(
        'SELECT pg_blocking_pids($1) AS blockers, wait_event_type, query FROM pg_stat_activity WHERE pid = $1',
        [waiter],
      );
    const row = rows[0];
    if (
      row !== undefined &&
      row.wait_event_type === 'Lock' &&
      row.blockers.includes(holder) &&
      row.query.includes('identity_users')
    )
      return;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Expected backend ${waiter} to be blocked by ${holder}`);
}
async function activeGrantCount(
  source: DataSource,
  plan: IsolatedPostgresPlan,
  user: string,
): Promise<number> {
  const rows: { count: number }[] = await source.query(
    `SELECT count(*)::int AS count FROM "${plan.schemaName}".identity_access_capabilities WHERE user_id = $1 AND capability = 'instructor' AND active`,
    [user],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('Missing grant count');
  return row.count;
}

async function insertUser(source: DataSource, plan: IsolatedPostgresPlan): Promise<string> {
  const id = randomUUID();
  await source.query(
    `INSERT INTO "${plan.schemaName}".identity_users (id, normalized_email, password_hash, created_at, updated_at) VALUES ($1, $2, 'synthetic-hash', clock_timestamp(), clock_timestamp())`,
    [id, `${id}@example.test`],
  );
  return id;
}
async function close(runner: QueryRunner): Promise<void> {
  if (runner.isTransactionActive) await runner.rollbackTransaction();
  if (!runner.isReleased) await runner.release();
}
function loopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string')
        return server.close(() => reject(new Error('No loopback port.')));
      return server.close((error) => (error === undefined ? resolve(address.port) : reject(error)));
    });
  });
}
