import type { Nullable } from '#shared/types/absence.types';

export interface LessonProgressKey {
  readonly learnerId: string;
  readonly acquiredCourseRevisionId: string;
  readonly stableLessonId: string;
}

export interface LessonProgress extends LessonProgressKey {
  readonly completedAt: Nullable<string>;
}
