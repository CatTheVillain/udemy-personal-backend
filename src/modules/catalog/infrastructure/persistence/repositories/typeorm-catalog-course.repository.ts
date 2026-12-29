import { EntityManager } from 'typeorm';

import { CourseEntity } from '../entities/course.entity';
import type { Nullable } from '#shared/types/absence.types';

/** Canonical Course row lock shared by Catalog writers and scoped consumers. */
export class TypeOrmCatalogCourseRepository {
  public constructor(private readonly entityManager: EntityManager) {}

  public async lockById(courseId: string, nowait = false): Promise<Nullable<CourseEntity>> {
    const queryRunner = this.entityManager.queryRunner;
    if (queryRunner === undefined || queryRunner.isReleased || !queryRunner.isTransactionActive)
      throw new Error('Catalog Course lock requires an active transaction manager.');
    return this.entityManager.getRepository(CourseEntity).findOne({
      where: { id: courseId },
      lock: nowait
        ? { mode: 'pessimistic_write', onLocked: 'nowait' }
        : { mode: 'pessimistic_write' },
    });
  }
}
