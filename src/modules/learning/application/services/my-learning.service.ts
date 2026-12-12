import type {
  ActorEnrollmentHistoryItem,
  ListMyLearningInput,
  MyLearningItem,
  MyLearningPage,
} from '../contracts/my-learning.contracts';
import type {
  LearningTransactionPort,
  LearningTransactionScope,
} from '../interfaces/learning-transaction.port';
import { LearningAccessPolicy } from './learning-access.policy';

export class MyLearningService {
  public constructor(private readonly transaction: LearningTransactionPort) {}

  /** Reads actor history in SQL page order under the Learning access checks. */
  public async list(input: ListMyLearningInput): Promise<MyLearningPage> {
    try {
      return await this.readPage(input);
    } catch (error) {
      if (!(error instanceof MyLearningPageInvalidatedError)) throw error;
    }
    // Revocation changes updatedAt, so reselect the whole page after the old scope has closed.
    return this.readPage(input);
  }

  private readPage(input: ListMyLearningInput): Promise<MyLearningPage> {
    return this.transaction.run(async (scope) => {
      const page = await scope.enrollmentRepository.listOwned(input);
      const rows = page.enrollments.map((enrollment, index) => ({ enrollment, index }));
      // Use a consistent Course lock order across learners, preserving the SQL page order on return.
      rows.sort((left, right) => left.enrollment.courseId.localeCompare(right.enrollment.courseId));
      const items = new Array<MyLearningItem>(rows.length);
      for (const { enrollment, index } of rows) {
        items[index] = await this.project(scope, input.actorId, enrollment);
      }
      return { items, totalItems: page.totalItems };
    });
  }

  private async project(
    scope: LearningTransactionScope,
    actorId: string,
    row: ActorEnrollmentHistoryItem,
  ): Promise<MyLearningItem> {
    if (row.status === 'REVOKED') return revokedHistory(row);
    const { catalogScopedPorts, enrollmentRepository } = scope;
    const snapshot = await catalogScopedPorts.snapshot.resolve({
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
    const { enrollment } = await enrollmentRepository.lockActorEnrollmentForMedia(target);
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
      snapshot.lessons.some(({ stableLessonId }) =>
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
    };
  }
}

class MyLearningPageInvalidatedError extends Error {}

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

function revokedHistory(row: ActorEnrollmentHistoryItem): MyLearningItem {
  return {
    ...historyIdentity(row),
    authorizedContentRevisionId: row.acquiredCourseRevisionId,
    accessState: 'REVOKED',
    restrictionNotice: null,
  };
}
