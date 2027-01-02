import { EntityManager, type SelectQueryBuilder } from 'typeorm';

import { CourseEntity } from '../entities/course.entity';
import type { CatalogLearningCourse } from '../read-models/catalog-learning-projection.read-model';
import type { Nullable } from '#shared/types/absence.types';

/** Canonical Course row lock shared by Catalog writers and scoped consumers. */
export class TypeOrmCatalogCourseRepository {
  public constructor(private readonly entityManager: EntityManager) {}

  public async lockById(courseId: string, nowait = false): Promise<Nullable<CourseEntity>> {
    return this.lockedById(courseId, nowait).getOne();
  }

  /** Reads the list authority under the same Course lock used by full consumers. */
  public async lockForLearningList(courseId: string): Promise<Nullable<CatalogLearningCourse>> {
    const row = await this.lockedById(courseId, false)
      .select('CourseEntity.id', 'id')
      .addSelect('CourseEntity.currentPublishedRevisionId', 'currentPublishedRevisionId')
      .addSelect('CourseEntity.courseVersion', 'courseVersion')
      .getRawOne<CatalogLearningCourse>();
    return row ?? null;
  }

  private lockedById(courseId: string, nowait: boolean): SelectQueryBuilder<CourseEntity> {
    // Raw TypeORM reads do not enforce the transaction required by the row lock.
    const queryRunner = this.entityManager.queryRunner;
    if (queryRunner === undefined || queryRunner.isReleased || !queryRunner.isTransactionActive)
      throw new Error('Catalog Course lock requires an active transaction manager.');
    return this.entityManager
      .getRepository(CourseEntity)
      .createQueryBuilder('CourseEntity')
      .setFindOptions({
        where: { id: courseId },
        lock: nowait
          ? { mode: 'pessimistic_write', onLocked: 'nowait' }
          : { mode: 'pessimistic_write' },
        take: 1,
      });
  }
}
