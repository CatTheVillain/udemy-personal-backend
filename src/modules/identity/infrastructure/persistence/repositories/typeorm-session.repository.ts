import { EntityManager } from 'typeorm';

import { SessionRepositoryPort } from '../../../application/interfaces/identity.ports';
import {
  ConsumePreAuthSessionInput,
  VerifyCurrentPreAuthInput,
  BootstrapPreAuthSessionAdmission,
  BootstrapPreAuthSessionInput,
  RevokeActiveSessionInput,
  RevokeAuthenticatedSessionInput,
  RotateAuthenticatedCsrfInput,
  RotatePreAuthCsrfInput,
  Session,
  SessionTransitionResult,
} from '../../../domain/identity.types';
import { SessionEntity } from '../entities/session.entity';
import { SessionPersistenceMapper } from '../mappers/session.persistence-mapper';
import type { Nullable, Optional } from '#shared/types/absence.types';

interface AdvisoryLockRow {
  readonly locked: boolean;
}

interface BootstrapPopulationRow {
  readonly population: number;
}

export class TypeOrmSessionRepository implements SessionRepositoryPort {
  public constructor(private readonly entityManager: EntityManager) {}

  public async insert(session: Session): Promise<void> {
    await this.entityManager
      .getRepository(SessionEntity)
      .insert(SessionPersistenceMapper.toEntity(session));
  }

  public async findById(id: string): Promise<Nullable<Session>> {
    const entity = await this.entityManager.getRepository(SessionEntity).findOneBy({ id });
    return entity === null ? null : SessionPersistenceMapper.toDomain(entity);
  }

  public async findByTokenHash(tokenHash: string): Promise<Nullable<Session>> {
    const entity = await this.entityManager.getRepository(SessionEntity).findOneBy({ tokenHash });
    return entity === null ? null : SessionPersistenceMapper.toDomain(entity);
  }

  public async findLockedById(id: string): Promise<Nullable<Session>> {
    const entity = await this.entityManager.getRepository(SessionEntity).findOne({
      where: { id },
      lock: { mode: 'pessimistic_write' },
    });
    return entity === null ? null : SessionPersistenceMapper.toDomain(entity);
  }

  public async findLockedAuthenticatedByTokenHash(tokenHash: string): Promise<Nullable<Session>> {
    const entity = await this.entityManager
      .getRepository(SessionEntity)
      .createQueryBuilder('session')
      .setLock('pessimistic_write')
      .where('session.token_hash = :tokenHash', { tokenHash })
      .andWhere("session.state = 'authenticated'")
      .andWhere('session.revoked_at IS NULL')
      .getOne();
    return entity === null ? null : SessionPersistenceMapper.toDomain(entity);
  }

  public async findCurrentLockedAuthenticated(
    id: string,
    tokenHash: string,
  ): Promise<Nullable<Session>> {
    const entity = await this.entityManager
      .getRepository(SessionEntity)
      .createQueryBuilder('session')
      .where('session.id = :id', { id })
      .andWhere('session.token_hash = :tokenHash', { tokenHash })
      .andWhere("session.state = 'authenticated'")
      .andWhere('session.revoked_at IS NULL')
      .andWhere('session.absolute_expires_at > clock_timestamp()')
      .andWhere('session.idle_expires_at > clock_timestamp()')
      .getOne();
    return entity === null ? null : SessionPersistenceMapper.toDomain(entity);
  }

  public async findAccessAdministrationCurrentLockedAuthenticated(
    id: string,
    tokenHash: string,
  ): Promise<Nullable<Session>> {
    const repository = this.entityManager.getRepository(SessionEntity);
    const locked = await repository.findOne({
      where: { id, tokenHash },
      lock: { mode: 'pessimistic_write' },
    });
    if (locked === null) return null;
    const current = await repository
      .createQueryBuilder('session')
      .where('session.id = :id', { id })
      .andWhere('session.token_hash = :tokenHash', { tokenHash })
      .andWhere("session.state = 'authenticated'")
      .andWhere('session.revoked_at IS NULL')
      .andWhere('session.absolute_expires_at > clock_timestamp()')
      .andWhere('session.idle_expires_at > clock_timestamp()')
      .getOne();
    return current === null ? null : SessionPersistenceMapper.toDomain(current);
  }

  public async rotateActivePreAuthCsrf(
    input: RotatePreAuthCsrfInput,
  ): Promise<SessionTransitionResult> {
    const table = this.entityManager.getRepository(SessionEntity).metadata.tablePath;
    const rows = await this.entityManager.query<readonly unknown[]>(
      `SELECT 1 FROM ${table}
       WHERE id = $1
         AND token_hash = $2
         AND state = 'pre_auth'
         AND revoked_at IS NULL
       FOR UPDATE`,
      [input.id, input.tokenHash],
    );
    if (rows.length === 0) return { affectedRows: 0 };
    const result = await this.entityManager
      .createQueryBuilder()
      .update(SessionEntity)
      .set({ csrfTokenHash: input.csrfTokenHash, lastSeenAt: input.now })
      .where('id = :id', { id: input.id })
      .andWhere('token_hash = :tokenHash', { tokenHash: input.tokenHash })
      .andWhere("state = 'pre_auth'")
      .andWhere('revoked_at IS NULL')
      .andWhere('absolute_expires_at > clock_timestamp()')
      .andWhere('idle_expires_at > clock_timestamp()')
      .execute();
    return toSessionTransitionResult(result.affected);
  }

  public async rotateCurrentAuthenticatedCsrf(
    input: RotateAuthenticatedCsrfInput,
  ): Promise<SessionTransitionResult> {
    const result = await this.entityManager
      .createQueryBuilder()
      .update(SessionEntity)
      .set({
        csrfTokenHash: input.csrfTokenHash,
        lastSeenAt: input.lastSeenAt,
        idleExpiresAt: input.idleExpiresAt,
      })
      .where('id = :id', { id: input.id })
      .andWhere('token_hash = :tokenHash', { tokenHash: input.tokenHash })
      .andWhere("state = 'authenticated'")
      .andWhere('revoked_at IS NULL')
      .andWhere('absolute_expires_at > clock_timestamp()')
      .andWhere('idle_expires_at > clock_timestamp()')
      .execute();
    return toSessionTransitionResult(result.affected);
  }

  public async consumeLockedPreAuth(
    input: ConsumePreAuthSessionInput,
  ): Promise<SessionTransitionResult> {
    const result = await this.entityManager
      .createQueryBuilder()
      .update(SessionEntity)
      .set({ state: 'revoked', revokedAt: () => 'clock_timestamp()' })
      .where('id = :id', { id: input.id })
      .andWhere('token_hash = :tokenHash', { tokenHash: input.tokenHash })
      .andWhere('csrf_token_hash = :csrfTokenHash', { csrfTokenHash: input.csrfTokenHash })
      .andWhere("state = 'pre_auth'")
      .andWhere('revoked_at IS NULL')
      .andWhere('absolute_expires_at > clock_timestamp()')
      .andWhere('idle_expires_at > clock_timestamp()')
      .execute();
    return toSessionTransitionResult(result.affected);
  }

  public async verifyCurrentLockedPreAuth(
    input: VerifyCurrentPreAuthInput,
  ): Promise<SessionTransitionResult> {
    const table = this.entityManager.getRepository(SessionEntity).metadata.tablePath;
    const rows = await this.entityManager.query<readonly unknown[]>(
      `SELECT 1 FROM ${table}
       WHERE id = $1
         AND token_hash = $2
         AND csrf_token_hash = $3
         AND state = 'pre_auth'
         AND revoked_at IS NULL
         AND absolute_expires_at > clock_timestamp()
         AND idle_expires_at > clock_timestamp()
       FOR UPDATE`,
      [input.id, input.tokenHash, input.csrfTokenHash],
    );
    return { affectedRows: rows.length === 0 ? 0 : 1 };
  }

  public async revokeActiveSession(
    input: RevokeActiveSessionInput,
  ): Promise<SessionTransitionResult> {
    const result = await this.entityManager
      .createQueryBuilder()
      .update(SessionEntity)
      .set({ state: 'revoked', revokedAt: () => 'clock_timestamp()' })
      .where('id = :id', { id: input.id })
      .andWhere('token_hash = :tokenHash', { tokenHash: input.tokenHash })
      .andWhere("state IN ('pre_auth', 'authenticated')")
      .andWhere('revoked_at IS NULL')
      .andWhere('absolute_expires_at > clock_timestamp()')
      .andWhere('idle_expires_at > clock_timestamp()')
      .execute();
    return toSessionTransitionResult(result.affected);
  }

  public async revokeCurrentAuthenticatedSession(
    input: RevokeAuthenticatedSessionInput,
  ): Promise<SessionTransitionResult> {
    const result = await this.entityManager
      .createQueryBuilder()
      .update(SessionEntity)
      .set({ state: 'revoked', revokedAt: () => 'clock_timestamp()' })
      .where('id = :id', { id: input.id })
      .andWhere('token_hash = :tokenHash', { tokenHash: input.tokenHash })
      .andWhere('csrf_token_hash = :csrfTokenHash', { csrfTokenHash: input.csrfTokenHash })
      .andWhere("state = 'authenticated'")
      .andWhere('revoked_at IS NULL')
      .andWhere('absolute_expires_at > clock_timestamp()')
      .andWhere('idle_expires_at > clock_timestamp()')
      .execute();
    return toSessionTransitionResult(result.affected);
  }

  public async revokeActiveAuthenticatedByUserId(userId: string): Promise<void> {
    await this.entityManager
      .getRepository(SessionEntity)
      .createQueryBuilder()
      .update(SessionEntity)
      .set({ state: 'revoked', revokedAt: () => 'clock_timestamp()' })
      .where('user_id = :userId', { userId })
      .andWhere("state = 'authenticated' AND revoked_at IS NULL")
      .andWhere('absolute_expires_at > clock_timestamp() AND idle_expires_at > clock_timestamp()')
      .execute();
  }

  public async admitBootstrapPreAuthSession(
    input: BootstrapPreAuthSessionInput,
  ): Promise<BootstrapPreAuthSessionAdmission> {
    const table = this.entityManager.getRepository(SessionEntity).metadata.tablePath;
    const lock = await this.entityManager.query<AdvisoryLockRow[]>(
      'SELECT pg_try_advisory_xact_lock(734_111_002) AS locked',
    );
    if (lock[0]?.locked !== true) return { kind: 'busy' };

    await this.entityManager.query(
      `WITH expired AS MATERIALIZED (
         SELECT id, absolute_expires_at AS eligible_at
         FROM ${table}
         WHERE state = 'pre_auth' AND absolute_expires_at <= $1
         ORDER BY absolute_expires_at, id
         LIMIT 256
       ), revoked AS MATERIALIZED (
         SELECT id, revoked_at AS eligible_at
         FROM ${table}
         WHERE state = 'revoked' AND user_id IS NULL
         ORDER BY revoked_at, id
         LIMIT 256
       ), candidates AS MATERIALIZED (
         SELECT id, eligible_at FROM expired
         UNION ALL
         SELECT id, eligible_at FROM revoked
         ORDER BY eligible_at, id
         LIMIT 256
       ), locked AS MATERIALIZED (
         SELECT sessions.id
         FROM ${table} AS sessions
         JOIN candidates ON candidates.id = sessions.id
         ORDER BY candidates.eligible_at, candidates.id
         FOR UPDATE OF sessions SKIP LOCKED
       )
       DELETE FROM ${table} AS sessions
       USING locked
       WHERE sessions.id = locked.id
         AND ((sessions.state = 'pre_auth' AND sessions.absolute_expires_at <= $1)
              OR (sessions.state = 'revoked' AND sessions.user_id IS NULL))`,
      [input.now],
    );

    const population = await this.entityManager.query<BootstrapPopulationRow[]>(
      `SELECT count(*)::int AS population
       FROM (
         SELECT 1
         FROM ${table}
         WHERE state = 'pre_auth'
            OR (state = 'revoked' AND user_id IS NULL)
         LIMIT 10001
       ) AS capped_population`,
    );
    if ((population[0]?.population ?? 10_001) >= 10_000) {
      return { kind: 'capacity_unavailable' };
    }
    await this.insert(input.session);
    return { kind: 'created' };
  }
}

function toSessionTransitionResult(affected: Optional<Nullable<number>>): SessionTransitionResult {
  if (affected === 0) return { affectedRows: 0 };
  if (affected === 1) return { affectedRows: 1 };
  throw new Error('Unexpected session transition result.');
}
