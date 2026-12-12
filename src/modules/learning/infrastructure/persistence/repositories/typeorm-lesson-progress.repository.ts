import { In, type EntityManager } from 'typeorm';
import type { Nullable } from '#shared/types/absence.types';

import type {
  FindLessonProgressForCurriculumInput,
  SetLessonProgressStateInput,
} from '../../../application/contracts/lesson-progress.contracts';
import type { LessonProgressRepository } from '../../../application/interfaces/lesson-progress.repository';
import type { LessonProgress, LessonProgressKey } from '../../../domain/lesson-progress';
import { LessonProgressEntity } from '../entities/lesson-progress.entity';
import { LessonProgressPersistenceMapper } from '../mappers/lesson-progress.persistence-mapper';

export class TypeOrmLessonProgressRepository implements LessonProgressRepository {
  private readonly mapper = new LessonProgressPersistenceMapper();

  public constructor(private readonly manager: EntityManager) {}

  public async find(input: LessonProgressKey): Promise<Nullable<LessonProgress>> {
    const row = await this.manager.getRepository(LessonProgressEntity).findOneBy(input);
    return row === null ? null : this.mapper.toDomain(row);
  }

  public async findForCurriculum(
    input: FindLessonProgressForCurriculumInput,
  ): Promise<readonly LessonProgress[]> {
    const rows = await this.manager.getRepository(LessonProgressEntity).findBy({
      learnerId: input.learnerId,
      acquiredCourseRevisionId: input.acquiredCourseRevisionId,
      stableLessonId: In(input.stableLessonIds),
    });
    return rows.map((row) => this.mapper.toDomain(row));
  }

  public async setCompletion(input: SetLessonProgressStateInput): Promise<LessonProgress> {
    const { completed, ...key } = input;
    const repository = this.manager.getRepository(LessonProgressEntity);
    const completedAt = completed ? (): string => 'clock_timestamp()' : null;
    const existing = await this.lock(key);
    if (existing === null) {
      const insertion = await repository
        .createQueryBuilder()
        .insert()
        .values({ ...key, completedAt })
        .onConflict('(learner_id, acquired_course_revision_id, stable_lesson_id) DO NOTHING')
        .returning(['learnerId'])
        .updateEntity(false)
        .execute();
      const returned: unknown = insertion.raw;
      if (!Array.isArray(returned) || returned.length > 1) {
        throw new Error('Progress insertion returned an invalid result.');
      }
      if (returned.length === 1) return this.requireProgress(key);
      if ((await this.lock(key)) === null) throw new Error('Conflicting progress is unavailable.');
    }

    const updated = await repository.update(key, {
      completedAt,
      updatedAt: () => 'clock_timestamp()',
    });
    if (updated.affected !== 1) throw new Error('Locked progress could not be updated.');
    return this.requireProgress(key);
  }

  private lock(key: LessonProgressKey): Promise<Nullable<LessonProgressEntity>> {
    return this.manager.getRepository(LessonProgressEntity).findOne({
      where: key,
      lock: { mode: 'pessimistic_write' },
    });
  }

  private async requireProgress(key: LessonProgressKey): Promise<LessonProgress> {
    const progress = await this.find(key);
    if (progress === null) throw new Error('Persisted progress is unavailable.');
    return progress;
  }
}
