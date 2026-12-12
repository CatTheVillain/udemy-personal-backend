import type { Nullable } from '#shared/types/absence.types';
import type { MyLearningAccessState } from '../../domain/learning.types';
import type { LockedActorEnrollment } from './enrollment.contracts';

export interface MyLearningPageQuery {
  readonly page: number;
  readonly limit: number;
}

export interface ListMyLearningInput extends MyLearningPageQuery {
  readonly actorId: string;
}

export interface ActorEnrollmentPage {
  readonly enrollments: readonly ActorEnrollmentHistoryItem[];
  readonly totalItems: number;
}

export interface ActorEnrollmentHistoryItem extends LockedActorEnrollment {
  readonly updatedAt: string;
}

export interface MyLearningItem {
  readonly enrollmentTarget: string;
  readonly courseId: string;
  readonly acquiredCourseRevisionId: string;
  readonly authorizedContentRevisionId: string;
  readonly accessState: MyLearningAccessState;
  readonly restrictionNotice: Nullable<string>;
  readonly updatedAt: string;
}

export interface MyLearningPage {
  readonly items: readonly MyLearningItem[];
  readonly totalItems: number;
}
