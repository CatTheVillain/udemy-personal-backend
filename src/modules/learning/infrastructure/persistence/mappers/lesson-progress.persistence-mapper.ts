import type { LessonProgress } from '../../../domain/lesson-progress';
import type { LessonProgressEntity } from '../entities/lesson-progress.entity';

export class LessonProgressPersistenceMapper {
  public toDomain(row: LessonProgressEntity): LessonProgress {
    return {
      learnerId: row.learnerId,
      acquiredCourseRevisionId: row.acquiredCourseRevisionId,
      stableLessonId: row.stableLessonId,
      completedAt: row.completedAt?.toISOString() ?? null,
    };
  }
}
