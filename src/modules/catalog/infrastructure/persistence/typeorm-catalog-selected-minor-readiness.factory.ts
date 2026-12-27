import type { EntityManager } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import { isUuid } from '#shared/validation/uuid.validation';
import { CATALOG_MEDIA_BINDING_PREPARATION_ABI } from '../../application/contracts/catalog-media-binding-preparation.contracts';
import {
  CatalogMediaBindingInvariantError,
  CatalogMediaBindingUnavailableError,
} from '../../application/contracts/catalog-media-binding.contracts';
import type {
  CatalogSelectedMinorAttestedReadiness,
  CatalogSelectedMinorAttestedReadinessResult,
  CatalogSelectedMinorReadiness,
  CatalogSelectedMinorReadinessResult,
  ResolveCatalogSelectedMinorReadinessInput,
} from '../../application/contracts/catalog-selected-minor-readiness.contracts';
import { CatalogMediaBindingMapper } from './mappers/catalog-media-binding.mapper';
import { TypeOrmCatalogMediaBindingRepository } from './repositories/typeorm-catalog-media-binding.repository';
import {
  TypeOrmCatalogSelectedMinorReadinessRepository,
  type CatalogSelectedMinorReadinessRow,
} from './repositories/typeorm-catalog-selected-minor-readiness.repository';
import { TypeOrmCatalogImmutableLessonReadFactory } from './typeorm-catalog-immutable-lesson-read.factory';
import { hasActiveCatalogMediaBindingTransaction } from './typeorm-catalog-media-binding.ports';

/** Reads producer evidence after the caller has retained the Course lock. */
export interface CreateCatalogSelectedMinorAttestedReadExportInput {
  readonly manager: EntityManager;
}

export interface CatalogSelectedMinorAttestedReadExport {
  readonly readiness: CatalogSelectedMinorAttestedReadiness;
}

export class TypeOrmCatalogSelectedMinorReadinessFactory {
  public static withManager(manager: EntityManager): CatalogSelectedMinorReadiness {
    return { resolve: (input) => resolveSelectedMinorReadiness(manager, input) };
  }

  public static createAttestedReadExport(
    input: CreateCatalogSelectedMinorAttestedReadExportInput,
  ): CatalogSelectedMinorAttestedReadExport {
    return {
      readiness: {
        resolveAttestedExact: (request) =>
          resolveAttestedSelectedMinorReadiness(input.manager, request),
      },
    };
  }
}

async function resolveSelectedMinorReadiness(
  manager: EntityManager,
  input: ResolveCatalogSelectedMinorReadinessInput,
): Promise<CatalogSelectedMinorReadinessResult> {
  const result = await resolveSelectedMinorReadinessFacts(manager, input);
  if (result.kind === 'NOT_READY') return result;
  return { kind: 'READY', expectedBinding: result.expectedBinding };
}

async function resolveAttestedSelectedMinorReadiness(
  manager: EntityManager,
  input: ResolveCatalogSelectedMinorReadinessInput,
): Promise<CatalogSelectedMinorAttestedReadinessResult> {
  const result = await resolveSelectedMinorReadinessFacts(manager, input);
  if (result.kind === 'NOT_READY') return result;
  if (result.expectedBinding.kind === 'ABSENT') {
    return { kind: 'READY', expectedBinding: { kind: 'ABSENT' } };
  }
  if (result.contentProvenanceId === null) {
    throw new CatalogMediaBindingInvariantError('SEALED_ROW_CORRUPT');
  }
  return {
    kind: 'READY',
    expectedBinding: {
      ...result.expectedBinding,
      contentProvenanceId: result.contentProvenanceId,
    },
  };
}

type CatalogSelectedMinorReadinessFacts =
  | { readonly kind: 'NOT_READY' }
  | {
      readonly kind: 'READY';
      readonly expectedBinding: import('../../application/contracts/catalog-selected-minor-readiness.contracts').CatalogSelectedMinorExactBinding;
      readonly contentProvenanceId: Nullable<string>;
    };

async function resolveSelectedMinorReadinessFacts(
  manager: EntityManager,
  input: ResolveCatalogSelectedMinorReadinessInput,
): Promise<CatalogSelectedMinorReadinessFacts> {
  if (!hasActiveCatalogMediaBindingTransaction(manager)) {
    throw new CatalogMediaBindingUnavailableError('LOCK_FAILURE');
  }
  if (
    !isUuid(input.acquiredCourseRevisionId) ||
    !isUuid(input.effectiveCourseRevisionId) ||
    !isUuid(input.stableLessonId)
  )
    throw new CatalogMediaBindingInvariantError('PUBLICATION_HISTORY_MISMATCH');

  const acquiredRevisionId = input.acquiredCourseRevisionId.toLowerCase();
  const effectiveRevisionId = input.effectiveCourseRevisionId.toLowerCase();
  const stableLessonId = input.stableLessonId.toLowerCase();
  if (acquiredRevisionId === effectiveRevisionId) {
    throw new CatalogMediaBindingInvariantError('PUBLICATION_HISTORY_MISMATCH');
  }
  const { membership } = TypeOrmCatalogImmutableLessonReadFactory.withManager(manager);
  const lineage = await membership.resolve({
    acquiredRevisionId,
    effectiveRevisionId,
    stableLessonId,
  });
  if (!lineage.member) throw new CatalogMediaBindingInvariantError('PUBLICATION_HISTORY_MISMATCH');

  const key = { catalogSnapshotId: effectiveRevisionId, stableLessonId };
  const row = await new TypeOrmCatalogSelectedMinorReadinessRepository(manager).findExact(key);
  if (row === null || (row.contentProvenanceId === null && row.mediaSourceKind !== null)) {
    throw new CatalogMediaBindingInvariantError('SEALED_ROW_CORRUPT');
  }
  if (!isPreparationComplete(row, effectiveRevisionId)) return { kind: 'NOT_READY' };

  // Check the immutable member key before admitting the separate CMB read.
  const binding = await new TypeOrmCatalogMediaBindingRepository(manager).findBinding(key);
  if (row.contentProvenanceId === null) {
    if (binding !== null || row.absenceCount === null || row.absenceCount < 1) {
      throw new CatalogMediaBindingInvariantError('SEALED_ROW_CORRUPT');
    }
    return { kind: 'READY', expectedBinding: { kind: 'ABSENT' }, contentProvenanceId: null };
  }
  if (
    row.bindingCount === null ||
    row.bindingCount < 1 ||
    binding === null ||
    binding.catalogSnapshotId !== effectiveRevisionId ||
    binding.stableLessonId !== stableLessonId ||
    binding.contentProvenanceId !== row.contentProvenanceId ||
    (row.mediaSourceKind !== null && binding.contentKind !== row.mediaSourceKind)
  )
    throw new CatalogMediaBindingInvariantError('SEALED_ROW_CORRUPT');

  const expectedBinding = new CatalogMediaBindingMapper().mapRead(binding, undefined);
  if (expectedBinding.kind !== 'FOUND')
    throw new CatalogMediaBindingInvariantError('SEALED_ROW_CORRUPT');
  return { kind: 'READY', expectedBinding, contentProvenanceId: row.contentProvenanceId };
}

function isPreparationComplete(row: CatalogSelectedMinorReadinessRow, revisionId: string): boolean {
  if (row.receiptSnapshotId === null) return false;
  if (row.receiptSnapshotId !== revisionId || row.producerOriginMatches !== true) {
    throw new CatalogMediaBindingInvariantError('PUBLICATION_HISTORY_MISMATCH');
  }
  if (row.state === 'COMPLETE') {
    if (!hasCompatibleCompleteEvidence(row, revisionId)) {
      throw new CatalogMediaBindingInvariantError('SEALED_ROW_CORRUPT');
    }
    return true;
  }
  if (hasOrdinaryIncompleteEvidence(row)) return false;
  if (row.state === 'RETRY_UNAVAILABLE' || row.state === 'INTEGRITY_UNAVAILABLE') {
    throw new CatalogMediaBindingUnavailableError('REPOSITORY_FAILURE');
  }
  throw new CatalogMediaBindingInvariantError('SEALED_ROW_CORRUPT');
}

function hasOrdinaryIncompleteEvidence(row: CatalogSelectedMinorReadinessRow): boolean {
  const { state, attempts, lastOutcome } = row;
  const pending = state === 'PENDING' && attempts === 0 && lastOutcome === null;
  const retryNotReady =
    state === 'RETRY_NOT_READY' && isPositiveInteger(attempts) && lastOutcome === 'NOT_READY';
  return (
    (pending || retryNotReady) &&
    row.retryAtFinite === true &&
    row.completedAtFinite === null &&
    row.abiVersion === null &&
    row.factsDigest === null &&
    row.membershipCount === null &&
    row.bindingCount === null &&
    row.absenceCount === null
  );
}

function hasCompatibleCompleteEvidence(
  row: CatalogSelectedMinorReadinessRow,
  revisionId: string,
): boolean {
  const { membershipCount, bindingCount, absenceCount } = row;
  return (
    row.lastOutcome === 'COMPLETE' &&
    isPositiveInteger(row.attempts) &&
    row.retryAtFinite === null &&
    row.completedAtFinite === true &&
    row.abiVersion === CATALOG_MEDIA_BINDING_PREPARATION_ABI &&
    typeof row.factsDigest === 'string' &&
    row.factsDigest.length === 64 &&
    /^[0-9a-f]{64}$/u.test(row.factsDigest) &&
    isPositiveInteger(membershipCount) &&
    isNonnegativeInteger(bindingCount) &&
    isNonnegativeInteger(absenceCount) &&
    bindingCount + absenceCount === membershipCount &&
    row.sealSnapshotId === revisionId &&
    row.sealMembershipCount === membershipCount &&
    row.sealBindingCount === bindingCount &&
    row.sealAbsenceCount === absenceCount
  );
}

function isPositiveInteger(value: unknown): value is number {
  return isNonnegativeInteger(value) && value > 0;
}

function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
