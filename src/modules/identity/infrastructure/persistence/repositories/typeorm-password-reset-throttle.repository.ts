import { randomUUID } from 'node:crypto';
import { EntityManager } from 'typeorm';

import { PASSWORD_RESET_REQUEST_LIMIT } from '../../../application/recovery/policies/password-recovery.policy';
import { PasswordResetThrottleRepositoryPort } from '../../../application/recovery/interfaces/password-recovery.ports';
import { ThrottleWindowInput } from '../../../domain/identity.types';
import { PasswordResetThrottleEntity } from '../entities/password-reset-throttle.entity';
import { PasswordRecoveryPersistenceMapper } from '../mappers/password-recovery.persistence-mapper';

const RECOVERY_FIRST_SEEN_LOCK = 734_111_005;
const THROTTLE_CAPACITY = 10_000;
const PRUNE_BATCH_SIZE = 256;

interface AdvisoryLockRow {
  readonly locked: boolean;
}

interface ThrottlePopulationRow {
  readonly population: number;
}

export class TypeOrmPasswordResetThrottleRepository implements PasswordResetThrottleRepositoryPort {
  public constructor(private readonly manager: EntityManager) {}

  public async consumeAttempt(input: ThrottleWindowInput): Promise<boolean> {
    const repository = this.manager.getRepository(PasswordResetThrottleEntity);
    const lookup = {
      where: { keyHash: input.keyHash },
      lock: { mode: 'pessimistic_write' as const },
    };
    let row = await repository.findOne(lookup);
    if (row === null) {
      const lock = await this.manager.query<AdvisoryLockRow[]>(
        'SELECT pg_try_advisory_xact_lock($1) AS locked',
        [RECOVERY_FIRST_SEEN_LOCK],
      );
      if (lock[0]?.locked !== true) return false;

      // Another transaction may have committed this key before first-seen admission.
      row = await repository.findOne(lookup);
      if (row === null) {
        if (!(await this.hasCapacity(repository.metadata.tablePath))) return false;
        await repository.insert(
          PasswordRecoveryPersistenceMapper.toThrottleEntity({
            id: randomUUID(),
            keyHash: input.keyHash,
            windowStartedAt: input.now,
            expiresAt: input.expiresAt,
            attemptCount: 1,
          }),
        );
        return true;
      }
    }

    if (row.expiresAt <= input.now) {
      row.windowStartedAt = input.now;
      row.expiresAt = input.expiresAt;
      row.attemptCount = 0;
    }
    if (row.attemptCount >= PASSWORD_RESET_REQUEST_LIMIT) return false;
    row.attemptCount += 1;
    await repository.save(row);
    return true;
  }

  private async hasCapacity(table: string): Promise<boolean> {
    await this.manager.query(
      `WITH expired AS MATERIALIZED (
         SELECT id FROM ${table}
         WHERE expires_at <= statement_timestamp()
         ORDER BY expires_at, id
         LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       DELETE FROM ${table} AS throttle USING expired WHERE throttle.id = expired.id`,
      [PRUNE_BATCH_SIZE],
    );
    const rows = await this.manager.query<ThrottlePopulationRow[]>(
      `SELECT count(*)::int AS population
       FROM (SELECT 1 FROM ${table} LIMIT $1) AS retained`,
      [THROTTLE_CAPACITY],
    );
    return (rows[0]?.population ?? THROTTLE_CAPACITY) < THROTTLE_CAPACITY;
  }
}
