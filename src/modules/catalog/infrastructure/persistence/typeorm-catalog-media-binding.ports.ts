import { EntityManager, QueryFailedError } from 'typeorm';

import {
  CatalogMediaBindingInvariantError,
  CatalogMediaBindingPreconditionError,
  CatalogMediaBindingUnavailableError,
  type CatalogMediaBindingLockResult,
  type CatalogMediaBindingReadResult,
  type ResolveCatalogMediaBindingInput,
  type SealCatalogMediaBindingInput,
  type SealCatalogMediaBindingResult,
  type SealCatalogSnapshotForAcquisitionInput,
} from '../../application/contracts/catalog-media-binding.contracts';
import type {
  CatalogMediaBindingReadPort,
  CatalogMediaBindingSealPort,
  CatalogMediaBindingSnapshotPort,
} from '../../application/interfaces/catalog-media-binding.ports';
import { isUuid } from '#shared/validation/uuid.validation';
import {
  CatalogMediaBindingMapper,
  isCatalogMediaBindingVersion,
} from './mappers/catalog-media-binding.mapper';
import { TypeOrmCatalogMediaBindingRepository } from './repositories/typeorm-catalog-media-binding.repository';
import { TypeOrmCatalogMediaBindingSealRepository } from './repositories/typeorm-catalog-media-binding-seal.repository';
import { TypeOrmCatalogMediaBindingSourceRepository } from './repositories/typeorm-catalog-media-binding-source.repository';

/** Uses one manager for the canonical source lock, then binding and seal state. */
export class TypeOrmCatalogMediaBindingSnapshotPort implements CatalogMediaBindingSnapshotPort {
  public constructor(
    private readonly manager: EntityManager,
    private readonly source: TypeOrmCatalogMediaBindingSourceRepository,
    private readonly bindings: TypeOrmCatalogMediaBindingRepository,
    private readonly seals: TypeOrmCatalogMediaBindingSealRepository,
    private readonly mapper: CatalogMediaBindingMapper,
  ) {}

  public async lockDescribeForSeal(
    input: SealCatalogSnapshotForAcquisitionInput,
  ): Promise<CatalogMediaBindingLockResult> {
    if (!hasActiveCatalogMediaBindingTransaction(this.manager)) {
      throw new CatalogMediaBindingUnavailableError('LOCK_FAILURE');
    }
    if (!isUuid(input?.catalogSnapshotId)) {
      throw new CatalogMediaBindingPreconditionError('SNAPSHOT_NOT_FOUND');
    }
    const source = await this.source.lockDescribeForSeal(input.catalogSnapshotId.toLowerCase());

    try {
      const bindings = await this.bindings.lockBindings(source.catalogSnapshotId);
      const seal = await this.seals.lockSeal(source.catalogSnapshotId);
      return this.mapper.mapSealContext(source, bindings, seal);
    } catch (error) {
      if (error instanceof CatalogMediaBindingInvariantError) throw error;
      throw new CatalogMediaBindingUnavailableError('LOCK_FAILURE');
    }
  }
}

/** Appends the complete partition while the Catalog source lock is still held. */
export class TypeOrmCatalogMediaBindingSealPort implements CatalogMediaBindingSealPort {
  public constructor(
    private readonly manager: EntityManager,
    private readonly bindings: TypeOrmCatalogMediaBindingRepository,
    private readonly seals: TypeOrmCatalogMediaBindingSealRepository,
    private readonly mapper: CatalogMediaBindingMapper,
  ) {}

  public async seal(input: SealCatalogMediaBindingInput): Promise<SealCatalogMediaBindingResult> {
    if (!hasActiveCatalogMediaBindingTransaction(this.manager)) {
      throw new CatalogMediaBindingUnavailableError('LOCK_FAILURE');
    }
    const row = this.mapper.mapSealInput(input);
    try {
      if (await this.seals.lockSeal(row.catalogSnapshotId)) {
        throw new CatalogMediaBindingInvariantError('DUPLICATE_OR_CONFLICTING_BINDING');
      }
      await this.bindings.insertBindings(
        input.readyBindings.map((binding) => this.mapper.toBindingEntity(binding)),
      );
      await this.seals.insertSeal(row);
      return { kind: 'SEALED', ...row };
    } catch (error) {
      if (error instanceof CatalogMediaBindingInvariantError) throw error;
      const sqlState = getSqlState(error);
      if (sqlState === '23505') {
        throw new CatalogMediaBindingInvariantError('DUPLICATE_OR_CONFLICTING_BINDING');
      }
      if (sqlState === '23514' || sqlState === '23503') {
        throw new CatalogMediaBindingInvariantError('SEALED_ROW_CORRUPT');
      }
      throw new CatalogMediaBindingUnavailableError('REPOSITORY_FAILURE');
    }
  }
}

/** Reads one exact persisted binding while the original caller manager is active. */
export class TypeOrmCatalogMediaBindingReadPort implements CatalogMediaBindingReadPort {
  public constructor(
    private readonly manager: EntityManager,
    private readonly bindings: TypeOrmCatalogMediaBindingRepository,
    private readonly mapper: CatalogMediaBindingMapper,
  ) {}

  public async resolve(
    input: ResolveCatalogMediaBindingInput,
  ): Promise<CatalogMediaBindingReadResult> {
    if (!hasActiveCatalogMediaBindingTransaction(this.manager)) {
      throw new CatalogMediaBindingUnavailableError('REPOSITORY_FAILURE');
    }
    if (
      !isUuid(input?.catalogSnapshotId) ||
      !isUuid(input.stableLessonId) ||
      (input.expectedLessonContentVersion !== undefined &&
        !isCatalogMediaBindingVersion(input.expectedLessonContentVersion))
    )
      throw new CatalogMediaBindingUnavailableError('MAPPER_FAILURE');

    try {
      const row = await this.bindings.findBinding(input);
      return this.mapper.mapRead(row, input.expectedLessonContentVersion);
    } catch (error) {
      if (error instanceof CatalogMediaBindingInvariantError) throw error;
      throw new CatalogMediaBindingUnavailableError('REPOSITORY_FAILURE');
    }
  }
}

export function hasActiveCatalogMediaBindingTransaction(manager: EntityManager): boolean {
  const runner = manager.queryRunner;
  return runner !== undefined && !runner.isReleased && runner.isTransactionActive;
}

function getSqlState(error: unknown): unknown {
  if (!(error instanceof QueryFailedError)) return undefined;
  const details: unknown = error.driverError;
  return typeof details === 'object' && details !== null && 'code' in details
    ? details.code
    : undefined;
}
