import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

import { DataSource, QueryRunner } from 'typeorm';

import { IdentityTransactionWork } from '../../../src/modules/identity/application/interfaces/identity.ports';
import { SessionEntity } from '../../../src/modules/identity/infrastructure/persistence/entities/session.entity';
import { UserEntity } from '../../../src/modules/identity/infrastructure/persistence/entities/user.entity';
import { TypeOrmIdentityTransactionAdapter } from '../../../src/modules/identity/infrastructure/persistence/typeorm-identity-transaction.adapter';

export interface TokenRow {
  readonly id: string;
  readonly user_id: string;
  readonly token_hash: string;
  readonly issued_at: Date;
  readonly expires_at: Date;
  readonly revoked_at: Date | null;
  readonly consumed_at: Date | null;
}

interface IntentRow {
  readonly id: string;
  readonly reset_token_id: string;
  readonly state: string;
}

interface LockWait {
  readonly pid: number;
  readonly blockers: readonly number[];
}

interface IndexRow {
  readonly indexdef: string;
}

interface LockControlCounter {
  readonly value: number;
}

interface HeldWork {
  readonly entered: AbortController;
  readonly allowed: AbortController;
  readonly settled: AbortController;
}

interface RecoveryWorkGate {
  waitUntilEntered(index: number): Promise<void>;
  release(index: number): void;
  waitUntilSettled(index: number): Promise<void>;
  releaseAll(): void;
  observed(): number;
  restore(): void;
}

export function holdRecoveryWork(count: number): RecoveryWorkGate {
  const held: HeldWork[] = Array.from({ length: count }, () => ({
    entered: new AbortController(),
    allowed: new AbortController(),
    settled: new AbortController(),
  }));
  const original = TypeOrmIdentityTransactionAdapter.prototype.run;
  const probe = jest.spyOn(TypeOrmIdentityTransactionAdapter.prototype, 'run');
  let observed = 0;
  probe.mockImplementation(async function <T>(
    this: TypeOrmIdentityTransactionAdapter,
    work: IdentityTransactionWork<T>,
  ): Promise<T> {
    const invoke = original<T>;
    const gate = work.purpose === 'password_reset_request' ? held[observed++] : undefined;
    if (gate === undefined) return invoke.call(this, work);

    gate.entered.abort();
    try {
      await waitForRelease(gate.allowed.signal);
      return await invoke.call(this, work);
    } finally {
      gate.settled.abort();
    }
  });

  function at(index: number): HeldWork {
    const gate = held[index];
    if (gate === undefined) throw new Error('The recovery control selected an unowned gate.');
    return gate;
  }

  return {
    waitUntilEntered: (index): Promise<void> => waitForRelease(at(index).entered.signal),
    release: (index): void => at(index).allowed.abort(),
    waitUntilSettled: (index): Promise<void> => waitForRelease(at(index).settled.signal),
    releaseAll(): void {
      for (const gate of held) gate.allowed.abort();
    },
    observed: (): number => observed,
    restore: (): void => probe.mockRestore(),
  };
}

async function waitForRelease(signal: AbortSignal): Promise<void> {
  if (!signal.aborted) await once(signal, 'abort');
}

export class RecoveryDatabase {
  public constructor(
    public readonly source: DataSource,
    private readonly schema: string,
    private readonly database: string,
  ) {}

  public async user(email: string): Promise<UserEntity> {
    return this.source.getRepository(UserEntity).findOneByOrFail({ normalizedEmail: email });
  }

  public async sessions(userId: string): Promise<SessionEntity[]> {
    return this.source.getRepository(SessionEntity).find({
      where: { userId },
      order: { id: 'ASC' },
    });
  }

  public async tokens(userId: string): Promise<TokenRow[]> {
    return this.source.query<TokenRow[]>(
      `SELECT * FROM ${this.schema}.identity_password_reset_tokens WHERE user_id = $1 ORDER BY issued_at, id`,
      [userId],
    );
  }

  public async tokenByHash(hash: string): Promise<TokenRow> {
    const [row] = await this.source.query<TokenRow[]>(
      `SELECT * FROM ${this.schema}.identity_password_reset_tokens WHERE token_hash = $1`,
      [hash],
    );
    if (row === undefined) throw new Error('Expected one committed reset token.');
    return row;
  }

  public async intent(id: string): Promise<IntentRow> {
    const [row] = await this.source.query<IntentRow[]>(
      `SELECT * FROM ${this.schema}.identity_password_reset_delivery_intents WHERE id = $1`,
      [id],
    );
    if (row === undefined) throw new Error('Expected a committed delivery intent.');
    return row;
  }

  public async waitForIntentState(id: string, expected: string): Promise<void> {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if ((await this.intent(id)).state === expected) return;
      await delay(20);
    }
    throw new Error(`The committed recovery intent did not reach ${expected}.`);
  }

  public async expireToken(id: string): Promise<TokenRow> {
    const [row] = await this.source.query<TokenRow[]>(
      `WITH expired AS (
         UPDATE ${this.schema}.identity_password_reset_tokens
         SET issued_at = clock_timestamp() - INTERVAL '35 minutes',
             expires_at = clock_timestamp() - INTERVAL '5 minutes'
         WHERE id = $1 RETURNING *
       ) SELECT * FROM expired WHERE expires_at < clock_timestamp()`,
      [id],
    );
    if (row === undefined) throw new Error('Synthetic token expiry was not applied.');
    return row;
  }

  public async verifyTokenConstraints(row: TokenRow): Promise<void> {
    const table = `${this.schema}.identity_password_reset_tokens`;
    await expect(
      this.source.query(
        `INSERT INTO ${table} (id, user_id, token_hash, issued_at, expires_at) VALUES
           (gen_random_uuid(), $1, $2, $3, $4)`,
        [row.user_id, row.token_hash, row.issued_at, row.expires_at],
      ),
    ).rejects.toMatchObject({ driverError: { code: '23505' } });
    await expect(
      this.source.query(`UPDATE ${table} SET expires_at = issued_at WHERE id = $1`, [row.id]),
    ).rejects.toMatchObject({ driverError: { code: '23514' } });
    await expect(
      this.source.query(
        `UPDATE ${table} SET revoked_at = issued_at, consumed_at = issued_at WHERE id = $1`,
        [row.id],
      ),
    ).rejects.toMatchObject({ driverError: { code: '23514' } });
    const indexes = await this.source.query<IndexRow[]>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = 'identity_password_reset_tokens'`,
      [this.schema],
    );
    expect(indexes.map(({ indexdef }) => indexdef)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/UNIQUE.*\(token_hash\)/i),
        expect.stringMatching(/\(user_id, issued_at(?: DESC)?[,)]/i),
      ]),
    );
  }

  public async withSessionWriteFailure<T>(operation: () => Promise<T>): Promise<T> {
    await this.source.query(
      `CREATE FUNCTION ${this.schema}.recovery_test_session_failure() RETURNS trigger AS $$
         BEGIN RAISE EXCEPTION 'synthetic session write failure'; END;
       $$ LANGUAGE plpgsql`,
    );
    try {
      await this.source.query(
        `CREATE TRIGGER recovery_test_session_failure BEFORE UPDATE OF revoked_at
         ON ${this.schema}.identity_sessions FOR EACH ROW
         WHEN (OLD.state = 'authenticated') EXECUTE FUNCTION ${this.schema}.recovery_test_session_failure()`,
      );
      return await operation();
    } finally {
      await this.source.query(
        `DROP TRIGGER IF EXISTS recovery_test_session_failure ON ${this.schema}.identity_sessions`,
      );
      await this.source.query(`DROP FUNCTION ${this.schema}.recovery_test_session_failure()`);
    }
  }

  public async holdUser(runner: QueryRunner, userId: string): Promise<void> {
    const result: readonly unknown[] = await runner.query(
      `SELECT id FROM ${this.schema}.identity_users WHERE id = $1 FOR UPDATE`,
      [userId],
    );
    expect(result).toHaveLength(1);
  }

  public async verifyContentionControl(): Promise<void> {
    const table = `${this.schema}.recovery_test_lock_control`;
    await this.source.query(`CREATE TABLE ${table} (value integer NOT NULL)`);
    try {
      await this.source.query(`INSERT INTO ${table} (value) VALUES (0)`);
      const holder = this.source.createQueryRunner();
      const writes: Promise<unknown>[] = [];
      await holder.startTransaction();
      try {
        await holder.query(`SELECT value FROM ${table} FOR UPDATE`);
        const holderPid = await this.pid(holder);
        const statement = `UPDATE ${table} SET value = value + 1`;
        writes.push(this.source.query(statement), this.source.query(statement));
        for (const pending of writes) void pending.catch(() => undefined);
        await this.waitForContention(holderPid, 'recovery_test_lock_control', 2);
        await holder.commitTransaction();
        await Promise.all(writes);
      } finally {
        if (holder.isTransactionActive) await holder.rollbackTransaction();
        await Promise.allSettled(writes);
        await holder.release();
      }
      const [result] = await this.source.query<LockControlCounter[]>(`SELECT value FROM ${table}`);
      expect(result?.value).toBe(2);
    } finally {
      await this.source.query(`DROP TABLE ${table}`);
    }
  }

  public async pid(runner: QueryRunner): Promise<number> {
    const rows: LockWait[] = await runner.query('SELECT pg_backend_pid() AS pid');
    const pid = rows[0]?.pid;
    if (pid === undefined) throw new Error('Expected PostgreSQL connection PID.');
    return pid;
  }

  public async waitForContention(
    holderPid: number,
    table: string,
    minimum: number,
  ): Promise<readonly LockWait[]> {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const waiting = await this.source.query<LockWait[]>(
        `SELECT pid, pg_blocking_pids(pid) AS blockers FROM pg_stat_activity
         WHERE datname = $1 AND wait_event_type = 'Lock' AND query ILIKE $2`,
        [this.database, `%${table}%`],
      );
      if (
        new Set(waiting.map(({ pid }) => pid)).size >= minimum &&
        waiting.some(({ blockers }) => blockers.includes(holderPid))
      ) {
        return waiting;
      }
      await delay(20);
    }
    throw new Error('PostgreSQL did not show the expected independent connections in contention.');
  }
}
