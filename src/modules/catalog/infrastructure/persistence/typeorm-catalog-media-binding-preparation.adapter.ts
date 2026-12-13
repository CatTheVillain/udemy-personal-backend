import { DataSource, EntityManager, QueryFailedError } from 'typeorm';

import type { Nullable, Optional } from '#shared/types/absence.types';

import type {
  CatalogMediaBindingPreparationAttempt,
  CatalogMediaBindingPreparationCursor,
  CatalogMediaBindingPreparationDiscoveryCursor,
  CatalogMediaBindingPreparationDiscoveryHint,
  CatalogMediaBindingPreparationDiscoveryPage,
  CatalogMediaBindingPreparationFailure,
  CatalogMediaBindingPreparationFailureOutcome,
  CatalogMediaBindingPreparationHint,
  CatalogMediaBindingPreparationIdentity,
} from '../../application/contracts/catalog-media-binding-preparation.contracts';
import {
  CatalogMediaBindingInvariantError,
  CatalogMediaBindingPreconditionError,
} from '../../application/contracts/catalog-media-binding.contracts';
import type { CatalogMediaBindingPreparationPort } from '../../application/interfaces/catalog-media-binding-preparation.ports';
import { CatalogMediaBindingRollbackSentinel } from '../../application/services/catalog-media-binding-rollback';
import { TypeOrmCatalogCourseRepository } from './repositories/typeorm-catalog-course.repository';
import { TypeOrmCatalogMediaBindingPreparationReceiptRepository } from './repositories/typeorm-catalog-media-binding-preparation-receipt.repository';
import { TypeOrmCatalogMediaBindingFactory } from './typeorm-catalog-media-binding.factory';

/** Owns the local DB budgets and the single-manager atomic preparation attempt. */
export class TypeOrmCatalogMediaBindingPreparationAdapter implements CatalogMediaBindingPreparationPort {
  public constructor(private readonly source: DataSource) {}

  public findDiscoveryUpperBound(): Promise<
    Nullable<CatalogMediaBindingPreparationDiscoveryCursor>
  > {
    return this.readReceipts((receipts) => receipts.findDiscoveryUpperBound());
  }

  /** Reads direct hints from the first bounded history window. */
  public async findUnreceipted(): Promise<readonly CatalogMediaBindingPreparationDiscoveryHint[]> {
    const { hints } = await this.readReceipts((receipts) => receipts.scanUnreceipted(null, null));
    return hints;
  }

  public scanUnreceipted(
    after: Nullable<CatalogMediaBindingPreparationDiscoveryCursor>,
    through: CatalogMediaBindingPreparationDiscoveryCursor,
  ): Promise<CatalogMediaBindingPreparationDiscoveryPage> {
    return this.readReceipts((receipts) => receipts.scanUnreceipted(after, through));
  }

  public materialize(identity: CatalogMediaBindingPreparationIdentity): Promise<void> {
    return this.source.transaction('READ COMMITTED', async (manager) => {
      await applyPreparationBudgets(manager);
      await new TypeOrmCatalogMediaBindingPreparationReceiptRepository(manager).materialize(
        identity,
      );
    });
  }

  public findDueUpperBound(): Promise<Nullable<CatalogMediaBindingPreparationCursor>> {
    return this.readReceipts((receipts) => receipts.findDueUpperBound());
  }

  public findDue(
    after: Nullable<CatalogMediaBindingPreparationCursor>,
    through: Optional<Nullable<CatalogMediaBindingPreparationCursor>> = undefined,
  ): Promise<readonly CatalogMediaBindingPreparationHint[]> {
    return this.readReceipts((receipts) => receipts.findDue(after, through));
  }

  public async attempt(
    hint: CatalogMediaBindingPreparationHint,
  ): Promise<CatalogMediaBindingPreparationAttempt> {
    let observed = hint;
    try {
      return await this.source.transaction('READ COMMITTED', async (manager) => {
        await applyPreparationBudgets(manager);
        const course = await new TypeOrmCatalogCourseRepository(manager).lockById(hint.courseId);
        if (course === null) throw new CatalogMediaBindingInvariantError('COURSE_MISMATCH');

        const receipts = new TypeOrmCatalogMediaBindingPreparationReceiptRepository(manager);
        const due = await receipts.lockDue(hint.catalogSnapshotId);
        if (due === null) return { kind: 'SKIPPED' };
        if (due.courseId !== course.id || due.publicationHistoryId !== hint.publicationHistoryId)
          throw new CatalogMediaBindingInvariantError('PUBLICATION_HISTORY_MISMATCH');
        observed = due;

        const preparation = TypeOrmCatalogMediaBindingFactory.forPreparation(manager);
        const fingerprint = await preparation.prepare(due);
        await receipts.complete({ observed: due, fingerprint });
        return { kind: 'COMPLETE' };
      });
    } catch (error) {
      return { kind: 'FAILED', observed, outcome: classifyPreparationFailure(error) };
    }
  }

  public recordFailure(failure: CatalogMediaBindingPreparationFailure): Promise<void> {
    return this.source.transaction('READ COMMITTED', async (manager) => {
      await applyPreparationBudgets(manager);
      await new TypeOrmCatalogMediaBindingPreparationReceiptRepository(manager).recordFailure(
        failure,
      );
    });
  }

  private readReceipts<Result>(
    read: (receipts: TypeOrmCatalogMediaBindingPreparationReceiptRepository) => Promise<Result>,
  ): Promise<Result> {
    return this.source.transaction('READ COMMITTED', async (manager) => {
      await applyPreparationBudgets(manager);
      return read(new TypeOrmCatalogMediaBindingPreparationReceiptRepository(manager));
    });
  }
}

async function applyPreparationBudgets(manager: EntityManager): Promise<void> {
  await manager.query("SET LOCAL lock_timeout = '250ms'");
  await manager.query("SET LOCAL statement_timeout = '2s'");
}

function classifyPreparationFailure(error: unknown): CatalogMediaBindingPreparationFailureOutcome {
  if (error instanceof CatalogMediaBindingRollbackSentinel) return error.attempt.kind;
  if (
    error instanceof CatalogMediaBindingInvariantError ||
    error instanceof CatalogMediaBindingPreconditionError ||
    isPreparationConstraintFailure(error)
  )
    return 'INTEGRITY_UNAVAILABLE';
  return 'UNAVAILABLE';
}

function isPreparationConstraintFailure(error: unknown): boolean {
  if (!(error instanceof QueryFailedError)) return false;
  const failure: unknown = error.driverError;
  return (
    typeof failure === 'object' &&
    failure !== null &&
    'code' in failure &&
    (failure.code === '23514' || failure.code === '23503')
  );
}
