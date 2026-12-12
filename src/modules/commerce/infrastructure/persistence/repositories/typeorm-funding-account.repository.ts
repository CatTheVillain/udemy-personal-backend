import type { EntityManager } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import { isUuid } from '#shared/validation/uuid.validation';
import type {
  RepoCreateFundingAccountInput,
  RepoCreateFundingAccountResult,
  RepoFindFundingAccountInput,
  RepoMoveAvailableToHeldInput,
  RepoMoveAvailableToHeldResult,
  RepoMoveHeldResult,
  RepoMoveHeldToAvailableInput,
  RepoMoveHeldToCapturedInput,
} from '../../../application/contracts/funding-account.contracts';
import type { FundingAccountRepositoryPort } from '../../../application/interfaces/funding-account.repository.port';
import type { FundingAccount } from '../../../domain/funding-account.types';
import type { FundingAccountRow } from '../entities/funding-account.entity';
import { CommerceReceiptInvariantError } from '../mappers/commerce-receipt.persistence-mapper';
import {
  FundingAccountInvariantError,
  FundingAccountPersistenceMapper,
  isNonnegativePostgresInteger,
  POSTGRES_INTEGER_MAX,
} from '../mappers/funding-account.persistence-mapper';
import {
  FundingReservationBinding,
  type FundingMovement,
  type HeldMovement,
  type ReserveMovement,
} from './funding-reservation-binding';

/** TypeORM returns both the PostgreSQL RETURNING rows and the affected count for a raw UPDATE. */
type FundingUpdateResult = [FundingAccountRow[], number];

/** Safe error for an unexpected adapter or database failure. */
export class FundingAccountPersistenceError extends Error {
  public constructor(message = 'Commerce funding account persistence failed.') {
    super(message);
    this.name = 'FundingAccountPersistenceError';
  }
}

/** Moves buckets in one caller-owned PostgreSQL transaction. */
export class TypeOrmFundingAccountRepository implements FundingAccountRepositoryPort {
  private readonly reservations: FundingReservationBinding;

  public constructor(
    private readonly manager: EntityManager,
    private readonly mapper: FundingAccountPersistenceMapper,
  ) {
    this.reservations = new FundingReservationBinding(manager);
  }

  public async findLocked(input: RepoFindFundingAccountInput): Promise<Nullable<FundingAccount>> {
    const table = `${this.transactionSchema()}.commerce_funding_accounts`;
    const [row] = await this.query<FundingAccountRow[]>(
      `SELECT * FROM ${table} WHERE actor_id = $1 AND currency_code = $2 FOR UPDATE`,
      [input.actorId, input.currencyCode],
    );
    return row === undefined ? null : this.mapper.toRecord(row);
  }

  public async findForReserveLocked(
    input: RepoFindFundingAccountInput,
  ): Promise<Nullable<FundingAccount>> {
    const table = `${this.transactionSchema()}.commerce_funding_accounts`;
    const [row] = await this.query<FundingAccountRow[]>(
      `SELECT * FROM ${table} WHERE actor_id = $1
       ORDER BY (currency_code = $2) DESC, currency_code
       LIMIT 1 FOR UPDATE`,
      [input.actorId, input.currencyCode],
    );
    return row === undefined ? null : this.mapper.toRecord(row);
  }

  public async create(
    input: RepoCreateFundingAccountInput,
  ): Promise<RepoCreateFundingAccountResult> {
    const table = `${this.transactionSchema()}.commerce_funding_accounts`;
    const row = this.mapper.toRow(input.account);
    const [inserted] = await this.query<FundingAccountRow[]>(
      `INSERT INTO ${table}
        (id, actor_id, currency_code, initial_minor_units, available_minor_units,
         held_minor_units, captured_minor_units, created_at, updated_at, version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (actor_id, currency_code) DO NOTHING
       RETURNING *`,
      [
        row.id,
        row.actor_id,
        row.currency_code,
        row.initial_minor_units,
        row.available_minor_units,
        row.held_minor_units,
        row.captured_minor_units,
        row.created_at,
        row.updated_at,
        row.version,
      ],
    );
    return inserted === undefined
      ? { kind: 'DUPLICATE' }
      : { kind: 'CREATED', account: this.mapper.toRecord(inserted) };
  }

  public moveAvailableToHeld(
    input: RepoMoveAvailableToHeldInput,
  ): Promise<RepoMoveAvailableToHeldResult> {
    return this.move(input, 'RESERVE');
  }

  public moveHeldToCaptured(input: RepoMoveHeldToCapturedInput): Promise<RepoMoveHeldResult> {
    return this.move(input, 'CAPTURE');
  }

  public moveHeldToAvailable(input: RepoMoveHeldToAvailableInput): Promise<RepoMoveHeldResult> {
    return this.move(input, 'RELEASE');
  }

  private async move(
    input: RepoMoveAvailableToHeldInput,
    movement: ReserveMovement,
  ): Promise<RepoMoveAvailableToHeldResult>;
  private async move(
    input: RepoMoveHeldToCapturedInput | RepoMoveHeldToAvailableInput,
    movement: HeldMovement,
  ): Promise<RepoMoveHeldResult>;
  private async move(
    input: RepoMoveAvailableToHeldInput,
    movement: FundingMovement,
  ): Promise<RepoMoveAvailableToHeldResult | RepoMoveHeldResult> {
    const schema = this.transactionSchema();
    const table = `${schema}.commerce_funding_accounts`;
    const reserve = movement === 'RESERVE';
    const { accountId, reservationId, amount, expectedVersion } = input;
    if (
      !isUuid(accountId) ||
      !isUuid(reservationId) ||
      !isNonnegativePostgresInteger(amount) ||
      !isNonnegativePostgresInteger(expectedVersion)
    ) {
      return { kind: 'INVARIANT_CORRUPT' };
    }

    try {
      // Take the account lock first. A waiting contender must read the winner's committed buckets.
      const [row] = await this.query<FundingAccountRow[]>(
        `SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`,
        [accountId],
      );
      if (row === undefined) return { kind: 'ACCOUNT_MISSING' };
      const account = this.mapper.toRecord(row);
      if (account.version !== expectedVersion) return { kind: 'VERSION_MISMATCH' };
      if (account.version === POSTGRES_INTEGER_MAX) return { kind: 'INVARIANT_CORRUPT' };

      const reservedAmount = await this.reservations.lockAmount(
        schema,
        reservationId,
        account,
        movement,
      );
      if (reservedAmount === null) return { kind: 'INVARIANT_CORRUPT' };
      if (reserve) {
        if (reservedAmount !== amount) return { kind: 'INVARIANT_CORRUPT' };
        if (account.availableMinorUnits < amount) return { kind: 'INSUFFICIENT_AVAILABLE' };
      } else if (reservedAmount !== amount || account.heldMinorUnits < amount) {
        return { kind: 'HELD_AMOUNT_MISMATCH' };
      }
    } catch (error: unknown) {
      if (
        error instanceof FundingAccountInvariantError ||
        error instanceof CommerceReceiptInvariantError
      ) {
        return { kind: 'INVARIANT_CORRUPT' };
      }
      throw new FundingAccountPersistenceError();
    }

    const source = reserve ? 'available_minor_units' : 'held_minor_units';
    const destination = reserve
      ? 'held_minor_units'
      : movement === 'CAPTURE'
        ? 'captured_minor_units'
        : 'available_minor_units';
    const [rows, affected] = await this.query<FundingUpdateResult>(
      `UPDATE ${table}
       SET ${source} = ${source} - $2::integer,
           ${destination} = (${destination}::bigint + $2::bigint)::integer,
           updated_at = statement_timestamp(),
           version = version + 1
       WHERE id = $1 AND version = $3 AND version < $4
         AND ${source} >= $2::integer AND ${destination}::bigint + $2::bigint <= $4
       RETURNING *`,
      [accountId, amount, expectedVersion, POSTGRES_INTEGER_MAX],
    );
    const updated = rows[0];
    if (affected === 0 && rows.length === 0) return { kind: 'INVARIANT_CORRUPT' };
    if (affected !== 1 || rows.length !== 1 || updated === undefined) {
      throw new FundingAccountPersistenceError();
    }
    // Any failure mapping the written row must propagate so the caller rolls back the write.
    return { kind: 'MOVED', account: this.mapper.toRecord(updated) };
  }

  private transactionSchema(): string {
    const runner = this.manager.queryRunner;
    if (runner === undefined || runner.isReleased || !runner.isTransactionActive) {
      throw new FundingAccountPersistenceError(
        'Commerce funding account persistence requires an active transaction manager.',
      );
    }
    const options = this.manager.connection.options;
    if (options.type !== 'postgres' || options.schema === undefined) {
      throw new FundingAccountPersistenceError(
        'Commerce funding account persistence requires a PostgreSQL schema.',
      );
    }
    return `"${options.schema.replaceAll('"', '""')}"`;
  }

  private async query<T>(sql: string, parameters: unknown[]): Promise<T> {
    try {
      return await this.manager.query<T>(sql, parameters);
    } catch {
      throw new FundingAccountPersistenceError();
    }
  }
}
