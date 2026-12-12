import type { Nullable } from '#shared/types/absence.types';
import type { LessonProgressKey } from '../../domain/lesson-progress';
import type { LearningAccessDenied, LearningLessonTargetInput } from './learning-access.contracts';

export interface SetLessonProgressInput extends LearningLessonTargetInput {
  readonly completed: boolean;
}

export interface SetLessonProgressStateInput extends LessonProgressKey {
  readonly completed: boolean;
}

export interface FindLessonProgressForCurriculumInput {
  readonly learnerId: string;
  readonly acquiredCourseRevisionId: string;
  readonly stableLessonIds: readonly string[];
}

export interface LearningLessonProgress {
  readonly enrollmentTarget: string;
  readonly stableLessonId: string;
  readonly completedAt: Nullable<string>;
}

export type ResolveLessonProgressResult =
  { readonly kind: 'FOUND'; readonly progress: LearningLessonProgress } | LearningAccessDenied;
