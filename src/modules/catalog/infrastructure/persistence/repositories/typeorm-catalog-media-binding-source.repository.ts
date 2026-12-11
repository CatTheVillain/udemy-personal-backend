import { EntityManager } from 'typeorm';

import {
  CatalogMediaBindingInvariantError,
  CatalogMediaBindingPreconditionError,
  CatalogMediaBindingUnavailableError,
} from '../../../application/contracts/catalog-media-binding.contracts';
import { catalogPostgresSchema } from './catalog-postgres-schema';
import { CoursePublicationHistoryEntity } from '../entities/course-publication-history.entity';
import { CourseRevisionEntity } from '../entities/course-revision.entity';
import { CourseRevisionLessonEntity } from '../entities/course-revision-lesson.entity';
import { TypeOrmCatalogCourseRepository } from './typeorm-catalog-course.repository';

export interface CatalogMediaBindingSource {
  readonly courseId: string;
  readonly catalogSnapshotId: string;
  readonly lessons: readonly CourseRevisionLessonEntity[];
}

/** Reads the exact authored revision and takes its source locks in Catalog order. */
export class TypeOrmCatalogMediaBindingSourceRepository {
  private readonly courses: TypeOrmCatalogCourseRepository;

  public constructor(private readonly manager: EntityManager) {
    this.courses = new TypeOrmCatalogCourseRepository(manager);
  }

  public async lockDescribeForSeal(catalogSnapshotId: string): Promise<CatalogMediaBindingSource> {
    try {
      return await this.lockSource(catalogSnapshotId);
    } catch (error) {
      if (
        error instanceof CatalogMediaBindingPreconditionError ||
        error instanceof CatalogMediaBindingInvariantError
      )
        throw error;
      throw new CatalogMediaBindingUnavailableError('LOCK_FAILURE');
    }
  }

  private async lockSource(catalogSnapshotId: string): Promise<CatalogMediaBindingSource> {
    const revisions = this.manager.getRepository(CourseRevisionEntity);
    // The immutable owner lookup takes no lock. Course must be the first locked row.
    const hint = await revisions.findOne({
      select: { courseId: true },
      where: { id: catalogSnapshotId },
    });
    if (hint === null) throw new CatalogMediaBindingPreconditionError('SNAPSHOT_NOT_FOUND');

    const course = await this.courses.lockById(hint.courseId);
    const revision = await revisions.findOne({
      where: { id: catalogSnapshotId },
      lock: { mode: 'pessimistic_write' },
    });
    if (course === null || revision === null || revision.courseId !== course.id) {
      throw new CatalogMediaBindingInvariantError('COURSE_MISMATCH');
    }
    if (revision.lifecycle !== 'ACCEPTED') {
      throw new CatalogMediaBindingPreconditionError('REVISION_NOT_ACCEPTED');
    }

    const history = await this.manager.getRepository(CoursePublicationHistoryEntity).findOne({
      where: { courseId: course.id, publishedRevisionId: revision.id },
      order: { courseVersion: 'ASC', id: 'ASC' },
      lock: { mode: 'pessimistic_read' },
    });
    if (history === null) {
      throw new CatalogMediaBindingPreconditionError('PUBLICATION_PROVENANCE_MISSING');
    }
    if (history.courseId !== course.id || history.publishedRevisionId !== revision.id) {
      throw new CatalogMediaBindingInvariantError('PUBLICATION_HISTORY_MISMATCH');
    }

    const schema = catalogPostgresSchema(this.manager);
    const membershipSeal = await this.manager.query<unknown[]>(
      `SELECT 1 FROM ${schema}.catalog_course_revision_membership_seals
        WHERE course_revision_id = $1 FOR SHARE`,
      [revision.id],
    );
    if (membershipSeal.length !== 1) {
      throw new CatalogMediaBindingPreconditionError('PUBLICATION_PROVENANCE_MISSING');
    }

    const lessons = await this.manager
      .getRepository(CourseRevisionLessonEntity)
      .createQueryBuilder('lesson')
      .where('lesson.courseRevisionId = :id', { id: revision.id })
      .orderBy('lesson.stableLessonId', 'ASC')
      .setLock('pessimistic_read')
      .getMany();
    return { courseId: course.id, catalogSnapshotId: revision.id, lessons };
  }
}
