import { EntityManager, QueryFailedError } from 'typeorm';

import {
  CatalogMediaBindingInvariantError,
  CatalogMediaBindingPreconditionError,
  CatalogMediaBindingUnavailableError,
  type CatalogAttestedMediaBindingReadResult,
  type CatalogMediaBindingLockResult,
  type CatalogMediaBindingReadResult,
  type ResolveCatalogMediaBindingInput,
  type ResolveCatalogAttestedMediaBindingInput,
  type SealCatalogMediaBindingInput,
  type SealCatalogMediaBindingResult,
  type SealCatalogSnapshotForAcquisitionInput,
} from '../../application/contracts/catalog-media-binding.contracts';
import type {
  CatalogAttestedMediaReadPort,
  CatalogMediaBindingReadPort,
  CatalogMediaBindingSealPort,
  CatalogMediaBindingSnapshotPort,
} from '../../application/interfaces/catalog-media-binding.ports';
import type { Optional } from '#shared/types/absence.types';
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
      const failure = getPostgresFailure(error);
      if (
        failure?.code === '40001' ||
        (failure?.code === '23505' && isCaptureIdentityConflict(failure, this.manager))
      ) {
        // A fixed snapshot may miss the committed seal despite acquiring the Course lock.
        throw new CatalogMediaBindingUnavailableError('LOCK_FAILURE');
      }
      if (failure?.code === '23505') {
        throw new CatalogMediaBindingInvariantError('DUPLICATE_OR_CONFLICTING_BINDING');
      }
      if (failure?.code === '23514' || failure?.code === '23503') {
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

/**
 * Resolves an exact serving tuple only after validating the complete immutable
 * Catalog seal with the same active transaction manager.
 */
export class TypeOrmCatalogAttestedMediaReadPort implements CatalogAttestedMediaReadPort {
  public constructor(
    private readonly manager: EntityManager,
    private readonly source: TypeOrmCatalogMediaBindingSourceRepository,
    private readonly bindings: TypeOrmCatalogMediaBindingRepository,
    private readonly seals: TypeOrmCatalogMediaBindingSealRepository,
    private readonly mapper: CatalogMediaBindingMapper,
  ) {}

  public async resolveAttestedExact(
    input: ResolveCatalogAttestedMediaBindingInput,
  ): Promise<CatalogAttestedMediaBindingReadResult> {
    if (
      !hasActiveCatalogMediaBindingTransaction(this.manager) ||
      !isUuid(input?.authorizedContentRevisionId) ||
      !isUuid(input.stableLessonId)
    )
      return { kind: 'UNAVAILABLE' };

    const authorizedContentRevisionId = input.authorizedContentRevisionId.toLowerCase();
    const stableLessonId = input.stableLessonId.toLowerCase();
    try {
      const source = await this.source.describeForAttestedRead(authorizedContentRevisionId);
      if (source === null) return { kind: 'ABSENT' };
      const bindings = await this.bindings.findBindings(authorizedContentRevisionId);
      const seal = await this.seals.findSeal(authorizedContentRevisionId);
      const sealed = this.mapper.mapSealContext(source, bindings, seal);
      if (!sealed.isSealed) return { kind: 'NOT_READY' };
      const row = bindings.find((candidate) => candidate.stableLessonId === stableLessonId) ?? null;
      return this.mapper.mapAttestedRead(
        sealed.context,
        { authorizedContentRevisionId, stableLessonId },
        row,
      );
    } catch {
      return { kind: 'UNAVAILABLE' };
    }
  }
}

export function hasActiveCatalogMediaBindingTransaction(manager: EntityManager): boolean {
  const runner = manager.queryRunner;
  return runner !== undefined && !runner.isReleased && runner.isTransactionActive;
}

interface PostgresFailure {
  readonly code: unknown;
  readonly schema?: unknown;
  readonly table?: unknown;
  readonly constraint?: unknown;
}

function getPostgresFailure(error: unknown): Optional<PostgresFailure> {
  if (!(error instanceof QueryFailedError)) return undefined;
  const details: unknown = error.driverError;
  return typeof details === 'object' && details !== null && 'code' in details ? details : undefined;
}

function isCaptureIdentityConflict(failure: PostgresFailure, manager: EntityManager): boolean {
  const options = manager.connection.options;
  return (
    options.type === 'postgres' &&
    typeof options.schema === 'string' &&
    failure.schema === options.schema &&
    ((failure.table === 'catalog_media_bindings' &&
      failure.constraint === 'pk_catalog_media_binding') ||
      (failure.table === 'catalog_media_binding_seals' &&
        failure.constraint === 'catalog_media_binding_seals_pkey'))
  );
}
