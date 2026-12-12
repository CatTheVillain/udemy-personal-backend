import type { Nullable } from '#shared/types/absence.types';
import type { LessonProgress, LessonProgressKey } from '../../domain/lesson-progress';
import type {
  FindLessonProgressForCurriculumInput,
  SetLessonProgressStateInput,
} from '../contracts/lesson-progress.contracts';

export interface LessonProgressRepository {
  find(input: LessonProgressKey): Promise<Nullable<LessonProgress>>;
  findForCurriculum(
    input: FindLessonProgressForCurriculumInput,
  ): Promise<readonly LessonProgress[]>;
  setCompletion(input: SetLessonProgressStateInput): Promise<LessonProgress>;
}
