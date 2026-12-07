import { EntityManager } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import { PasswordResetTokenRepositoryPort } from '../../../application/recovery/interfaces/password-recovery.ports';
import {
  PasswordResetToken,
  PasswordResetTokenOwner,
} from '../../../domain/password-recovery.types';
import { PasswordResetTokenEntity } from '../entities/password-reset-token.entity';
import { PasswordRecoveryPersistenceMapper } from '../mappers/password-recovery.persistence-mapper';

const EXPIRED_TOKEN_GRACE_SECONDS = 60 * 60;
const PRUNE_BATCH_SIZE = 256;

interface TransitionedTokenRow {
  readonly id: string;
}

export class TypeOrmPasswordResetTokenRepository implements PasswordResetTokenRepositoryPort {
  public constructor(private readonly manager: EntityManager) {}

  public async insert(token: PasswordResetToken): Promise<void> {
    await this.manager
      .getRepository(PasswordResetTokenEntity)
      .insert(PasswordRecoveryPersistenceMapper.toTokenEntity(token));
  }

  public async findOwnerByHash(tokenHash: string): Promise<Nullable<PasswordResetTokenOwner>> {
    const row = await this.manager
      .getRepository(PasswordResetTokenEntity)
      .findOne({ select: { id: true, userId: true }, where: { tokenHash } });
    return row === null ? null : PasswordRecoveryPersistenceMapper.toTokenOwner(row);
  }

  public async lockById(id: string): Promise<boolean> {
    const row = await this.manager
      .getRepository(PasswordResetTokenEntity)
      .findOne({ select: { id: true }, where: { id }, lock: { mode: 'pessimistic_write' } });
    return row !== null;
  }

  public async consumeLocked(id: string): Promise<boolean> {
    const table = this.manager.getRepository(PasswordResetTokenEntity).metadata.tablePath;
    // Evaluate expiry after the caller obtains the token lock, with a single transition timestamp.
    const rows = await this.manager.query<TransitionedTokenRow[]>(
      `WITH transition AS MATERIALIZED (SELECT clock_timestamp() AS instant),
       consumed AS (
         UPDATE ${table} AS token
         SET consumed_at = transition.instant
         FROM transition
         WHERE token.id = $1 AND token.revoked_at IS NULL AND token.consumed_at IS NULL
           AND token.issued_at <= transition.instant AND token.expires_at > transition.instant
         RETURNING token.id
       )
       SELECT id FROM consumed`,
      [id],
    );
    return rows.length === 1;
  }

  public async revokeActiveByUserId(userId: string): Promise<readonly string[]> {
    const table = this.manager.getRepository(PasswordResetTokenEntity).metadata.tablePath;
    const rows = await this.manager.query<TransitionedTokenRow[]>(
      `WITH transition AS MATERIALIZED (SELECT clock_timestamp() AS instant),
       revoked AS (
         UPDATE ${table} AS token
         SET revoked_at = greatest(token.issued_at, transition.instant)
         FROM transition
         WHERE token.user_id = $1 AND token.revoked_at IS NULL AND token.consumed_at IS NULL
           AND token.expires_at > transition.instant
         RETURNING token.id
       )
       SELECT id FROM revoked`,
      [userId],
    );
    return rows.map((row) => row.id);
  }

  public async pruneExpired(): Promise<void> {
    const table = this.manager.getRepository(PasswordResetTokenEntity).metadata.tablePath;
    // The grace period preserves acknowledgement history when a token has just expired.
    await this.manager.query(
      `WITH expired AS MATERIALIZED (
         SELECT id FROM ${table}
         WHERE expires_at <= statement_timestamp() - make_interval(secs => $1)
         ORDER BY expires_at, id
         LIMIT $2 FOR UPDATE SKIP LOCKED
       )
       DELETE FROM ${table} AS token USING expired WHERE token.id = expired.id`,
      [EXPIRED_TOKEN_GRACE_SECONDS, PRUNE_BATCH_SIZE],
    );
  }
}
