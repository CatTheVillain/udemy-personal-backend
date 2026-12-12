import type { Nullable } from '#shared/types/absence.types';
import type {
  CatalogLearningLessonDescriptor,
  CatalogLearningSnapshot,
} from '../../../catalog/application/contracts/catalog-learning-snapshot.contracts';
import type {
  FindActorEnrollmentTargetHintInput,
  LockedActorEnrollment,
} from './enrollment.contracts';

export type LearningTargetInput = FindActorEnrollmentTargetHintInput;

export interface LearningLessonTargetInput extends LearningTargetInput {
  readonly stableLessonId: string;
}

export type LearningAccessDenial = 'TARGET_HIDDEN' | 'RESTRICTION_DENIED' | 'MEMBERSHIP_DENIED';

export interface LearningAccessDenied {
  readonly kind: 'DENIED';
  readonly denial: LearningAccessDenial;
}

export interface LearningAccessAuthorized {
  readonly kind: 'AUTHORIZED';
  readonly enrollment: LockedActorEnrollment;
  readonly snapshot: CatalogLearningSnapshot;
}

export type ResolveLearningAccessResult = LearningAccessAuthorized | LearningAccessDenied;

export interface LearningCurriculumLesson extends CatalogLearningLessonDescriptor {
  readonly completedAt: Nullable<string>;
}

export interface LearningCurriculum {
  readonly enrollmentTarget: string;
  readonly courseId: string;
  readonly acquiredCourseRevisionId: string;
  readonly authorizedContentRevisionId: string;
  readonly lessons: readonly LearningCurriculumLesson[];
}

export type GetLearningCurriculumResult =
  { readonly kind: 'FOUND'; readonly curriculum: LearningCurriculum } | LearningAccessDenied;
