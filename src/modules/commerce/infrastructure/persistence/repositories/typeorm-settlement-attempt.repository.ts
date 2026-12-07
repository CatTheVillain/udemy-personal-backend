import type { EntityManager } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import type {
  RepoCreateSettlementAttemptInput,
  RepoCreateSettlementAttemptResult,
  RepoFindSettlementAttemptInput,
  RepoTransitionSettlementAttemptInput,
  RepoTransitionSettlementAttemptResult,
} from '../../../application/contracts/settlement-attempt.contracts';
import type { SettlementAttemptRepositoryPort } from '../../../application/interfaces/settlement-attempt.repository.port';
import type { SettlementAttempt } from '../../../domain/settlement-attempt.types';
import type { SettlementAttemptRow } from '../entities/settlement-attempt.entity';
import type { SettlementAttemptPersistenceMapper } from '../mappers/settlement-attempt.persistence-mapper';
import {
  isCommerceSettlementState,
  parseCommerceInstant,
} from '../mappers/commerce-persistence-values';
import { POSTGRES_INTEGER_MAX } from '../mappers/funding-account.persistence-mapper';
import { CommercePersistenceError, CommerceTransactionQuery } from './commerce-transaction-query';

/** Owns settlement attempt rows under the caller's transaction. */
export class TypeOrmSettlementAttemptRepository implements SettlementAttemptRepositoryPort {
  private readonly sql: CommerceTransactionQuery;

  public constructor(
    manager: EntityManager,
    private readonly mapper: SettlementAttemptPersistenceMapper,
  ) {
    this.sql = new CommerceTransactionQuery(manager);
  }

  public async create(
    input: RepoCreateSettlementAttemptInput,
  ): Promise<RepoCreateSettlementAttemptResult> {
    const table = `${this.sql.transactionSchema()}.commerce_settlement_attempts`;
    const attempt = this.mapper.toRow(input.attempt);
    const [row] = await this.sql.query<SettlementAttemptRow[]>(
      `INSERT INTO ${table}
        (id, order_id, state, expires_at, captured_at,
         released_at, expired_at, version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (order_id) DO NOTHING
       RETURNING *`,
      [
        attempt.id,
        attempt.order_id,
        attempt.state,
        attempt.expires_at,
        attempt.captured_at,
        attempt.released_at,
        attempt.expired_at,
        attempt.version,
      ],
    );
    return row === undefined
      ? { kind: 'DUPLICATE' }
      : { kind: 'CREATED', attempt: this.mapper.toRecord(row) };
  }

  public async findLocked(
    input: RepoFindSettlementAttemptInput,
  ): Promise<Nullable<SettlementAttempt>> {
    const table = `${this.sql.transactionSchema()}.commerce_settlement_attempts`;
    const [row] = await this.sql.query<SettlementAttemptRow[]>(
      `SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`,
      [input.attemptId],
    );
    return row === undefined ? null : this.mapper.toRecord(row);
  }

  public async transition(
    input: RepoTransitionSettlementAttemptInput,
  ): Promise<RepoTransitionSettlementAttemptResult> {
    const table = `${this.sql.transactionSchema()}.commerce_settlement_attempts`;
    const attempt = await this.findLocked(input);
    if (attempt === null) return { kind: 'MISSING' };
    if (
      attempt.state !== 'RESERVED' ||
      input.fromState !== 'RESERVED' ||
      !isCommerceSettlementState(input.toState) ||
      input.toState === 'RESERVED'
    ) {
      return { kind: 'ILLEGAL_STATE' };
    }
    if (attempt.version !== input.expectedVersion) return { kind: 'VERSION_MISMATCH' };
    if (attempt.version === POSTGRES_INTEGER_MAX) throw new CommercePersistenceError();

    const updated = await this.sql.updateOne<SettlementAttemptRow>(
      `UPDATE ${table}
       SET state = $2,
           captured_at = CASE WHEN $2 = 'CAPTURED' THEN $3 ELSE captured_at END,
           released_at = CASE WHEN $2 = 'RELEASED' THEN $3 ELSE released_at END,
           expired_at = CASE WHEN $2 = 'EXPIRED' THEN $3 ELSE expired_at END,
           version = version + 1
       WHERE id = $1 AND state = 'RESERVED' AND version = $4 AND version < $5
       RETURNING *`,
      [
        input.attemptId,
        input.toState,
        parseCommerceInstant(input.at),
        input.expectedVersion,
        POSTGRES_INTEGER_MAX,
      ],
    );
    return { kind: 'TRANSITIONED', attempt: this.mapper.toRecord(updated) };
  }
}
