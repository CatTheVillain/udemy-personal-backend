import type { Nullable } from '#shared/types/absence.types';
import type {
  EnrollmentOrganizationState,
  MyLearningAccessState,
} from '../../domain/learning.types';
import type { LockedActorEnrollment } from './enrollment.contracts';

export interface MyLearningPageQuery {
  readonly page: number;
  readonly limit: number;
  readonly organizationState?: EnrollmentOrganizationState;
}

export interface ListMyLearningInput extends MyLearningPageQuery {
  readonly actorId: string;
}

export interface ActorEnrollmentPage {
  readonly enrollments: readonly ActorEnrollmentListItem[];
  readonly totalItems: number;
}

export interface ActorEnrollmentHistoryItem extends LockedActorEnrollment {
  readonly updatedAt: string;
}

export interface ActorEnrollmentOrganizationHistoryItem extends ActorEnrollmentHistoryItem {
  readonly organizationState: EnrollmentOrganizationState;
  readonly archivedAt: Nullable<string>;
  readonly organizationVersion: string;
}

export type ActorEnrollmentListItem =
  ActorEnrollmentHistoryItem | ActorEnrollmentOrganizationHistoryItem;

export interface MyLearningItem {
  readonly enrollmentTarget: string;
  readonly courseId: string;
  readonly acquiredCourseRevisionId: string;
  readonly authorizedContentRevisionId: string;
  readonly accessState: MyLearningAccessState;
  readonly restrictionNotice: Nullable<string>;
  readonly updatedAt: string;
  readonly organizationState?: EnrollmentOrganizationState;
  readonly archivedAt?: Nullable<string>;
  readonly organizationVersion?: string;
}

export interface MyLearningPage {
  readonly items: readonly MyLearningItem[];
  readonly totalItems: number;
}
