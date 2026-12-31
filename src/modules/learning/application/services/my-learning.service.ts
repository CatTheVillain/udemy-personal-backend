import type { CatalogLearningListSnapshotPort } from '../../../catalog/application/interfaces/catalog-learning-snapshot.port';
import type {
  ActorEnrollmentHistoryItem,
  ActorEnrollmentListItem,
  ActorEnrollmentOrganizationHistoryItem,
  ListMyLearningInput,
  MyLearningItem,
  MyLearningPage,
} from '../contracts/my-learning.contracts';
import type {
  LearningTransactionPort,
  LearningTransactionScope,
} from '../interfaces/learning-transaction.port';
import { LearningTransactionRetryableError } from '../interfaces/learning-transaction.port';
import { LearningAccessPolicy } from './learning-access.policy';
import type { EnrollmentOrganizationState } from '../../domain/learning.types';
import type { Nullable } from '#shared/types/absence.types';

export class MyLearningService {
  public constructor(private readonly transaction: LearningTransactionPort) {}

  /** Reads actor history in SQL page order under the Learning access checks. */
  public async list(input: ListMyLearningInput): Promise<MyLearningPage> {
    if (input.organizationState !== undefined) return this.listFiltered(input);
    try {
      return await this.readPage(input);
    } catch (error) {
      if (!(error instanceof MyLearningPageInvalidatedError)) throw error;
    }
    // Revocation changes updatedAt, so reselect the whole page after the old scope has closed.
    return this.readPage(input);
  }

  private async listFiltered(input: ListMyLearningInput): Promise<MyLearningPage> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await this.transaction.runRepeatableRead((scope) => this.readScope(scope, input));
      } catch (error: unknown) {
        if (!(
          error instanceof MyLearningPageInvalidatedError ||
          error instanceof LearningTransactionRetryableError
        )) {
          throw error;
        }
      }
    }
    throw new MyLearningOrganizationUnavailableError();
  }

  private readPage(input: ListMyLearningInput): Promise<MyLearningPage> {
    return this.transaction.run((scope) => this.readScope(scope, input));
  }

  private async readScope(
    scope: LearningTransactionScope,
    input: ListMyLearningInput,
  ): Promise<MyLearningPage> {
    const page = await scope.enrollmentRepository.listOwned(input);
    const activeRows =
      page.enrollments.length < 2 ? [] : page.enrollments.filter((row) => row.status === 'ACTIVE');
    const snapshotResolver =
      activeRows.length < 2
        ? scope.catalogScopedPorts.listSnapshot
        : scope.catalogScopedPorts.listSnapshotForPage(
            activeRows.map((row) => ({
              courseId: row.courseId,
              acquiredCourseRevisionId: row.acquiredCourseRevisionId,
            })),
          );
    const rows = page.enrollments.map((enrollment, index) => ({ enrollment, index }));
    // Use a consistent Course lock order across learners, preserving the SQL page order on return.
    rows.sort((left, right) => left.enrollment.courseId.localeCompare(right.enrollment.courseId));
    const items = new Array<MyLearningItem>(rows.length);
    for (const { enrollment, index } of rows) {
      items[index] = await this.project(scope, input, enrollment, snapshotResolver);
    }
    return { items, totalItems: page.totalItems };
  }

  private async project(
    scope: LearningTransactionScope,
    input: ListMyLearningInput,
    row: ActorEnrollmentListItem,
    snapshotResolver: CatalogLearningListSnapshotPort,
  ): Promise<MyLearningItem> {
    if (row.status === 'REVOKED') return revokedHistory(input, row);
    const { actorId } = input;
    const { catalogScopedPorts, enrollmentRepository } = scope;
    const snapshot = await snapshotResolver.resolve({
      actorId,
      courseId: row.courseId,
      acquiredCourseRevisionId: row.acquiredCourseRevisionId,
    });
    if (
      snapshot === null ||
      snapshot.courseId !== row.courseId ||
      snapshot.acquiredCourseRevisionId !== row.acquiredCourseRevisionId
    ) {
      throw new Error('My Learning snapshot is unavailable.');
    }
    const target = { actorId, enrollmentTarget: row.enrollmentTarget };
    const enrollment = await enrollmentRepository.lockActorEnrollmentForList(target);
    if (
      enrollment === null ||
      !LearningAccessPolicy.matchesOwnedEnrollment(target, row, enrollment)
    ) {
      throw new Error('My Learning enrollment is unavailable.');
    }
    if (enrollment.status === 'REVOKED') {
      throw new MyLearningPageInvalidatedError('My Learning enrollment changed during list read.');
    }

    const restricted =
      snapshot.restriction.scope === 'WHOLE_COURSE' ||
      snapshot.stableLessonIds.some((stableLessonId) =>
        LearningAccessPolicy.isLessonRestricted(snapshot, stableLessonId),
      );
    let restrictionNotice = null;
    if (restricted) {
      const restriction = await catalogScopedPorts.restriction.resolve({
        actorId,
        courseId: row.courseId,
      });
      restrictionNotice = restriction.restricted ? restriction.publicReason : null;
    }

    return {
      ...historyIdentity(row),
      authorizedContentRevisionId: snapshot.authorizedContentRevisionId,
      accessState: restricted ? 'RESTRICTED' : 'AVAILABLE',
      restrictionNotice,
      ...organizationFields(input, row),
    };
  }
}

class MyLearningPageInvalidatedError extends Error {}

export class MyLearningOrganizationUnavailableError extends Error {
  public constructor() {
    super('Filtered My Learning view could not reach a consistent snapshot.');
    this.name = 'MyLearningOrganizationUnavailableError';
  }
}

interface MyLearningHistoryIdentity {
  readonly enrollmentTarget: string;
  readonly courseId: string;
  readonly acquiredCourseRevisionId: string;
  readonly updatedAt: string;
}

function historyIdentity(row: ActorEnrollmentHistoryItem): MyLearningHistoryIdentity {
  return {
    enrollmentTarget: row.enrollmentTarget,
    courseId: row.courseId,
    acquiredCourseRevisionId: row.acquiredCourseRevisionId,
    updatedAt: row.updatedAt,
  };
}

function organizationFields(
  input: ListMyLearningInput,
  row: ActorEnrollmentListItem,
): Pick<MyLearningItem, 'organizationState' | 'archivedAt' | 'organizationVersion'> {
  if (input.organizationState === undefined) return {};
  if (!isOrganizationHistory(row)) {
    throw new Error('Filtered My Learning organization fields are unavailable.');
  }
  return {
    organizationState: row.organizationState,
    archivedAt: row.archivedAt,
    organizationVersion: row.organizationVersion,
  };
}

function isOrganizationHistory(
  row: ActorEnrollmentListItem,
): row is ActorEnrollmentOrganizationHistoryItem {
  return 'organizationVersion' in row;
}

function revokedHistory(input: ListMyLearningInput, row: ActorEnrollmentListItem): MyLearningItem {
  return {
    ...historyIdentity(row),
    authorizedContentRevisionId: row.acquiredCourseRevisionId,
    accessState: 'REVOKED',
    restrictionNotice: null,
    ...organizationFields(input, row),
  };
}
