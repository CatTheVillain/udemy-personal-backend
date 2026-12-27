import { EntityManager } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import type { CatalogMediaBindingPreparationIdentity } from '../../../application/contracts/catalog-media-binding-preparation.contracts';
import {
  CatalogMediaBindingInvariantError,
  CatalogMediaBindingPreconditionError,
  CatalogMediaBindingUnavailableError,
} from '../../../application/contracts/catalog-media-binding.contracts';
import { CoursePublicationHistoryEntity } from '../entities/course-publication-history.entity';
import { CourseRevisionEntity } from '../entities/course-revision.entity';
import { CourseRevisionLessonEntity } from '../entities/course-revision-lesson.entity';
import { catalogPostgresSchema } from './catalog-postgres-schema';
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
      return await this.lockAcquisitionSource(catalogSnapshotId);
    } catch (error) {
      if (
        error instanceof CatalogMediaBindingPreconditionError ||
        error instanceof CatalogMediaBindingInvariantError
      )
        throw error;
      throw new CatalogMediaBindingUnavailableError('LOCK_FAILURE');
    }
  }

  /** Read-only immutable source projection for a previously authorized revision. */
  public async describeForAttestedRead(
    catalogSnapshotId: string,
  ): Promise<Nullable<CatalogMediaBindingSource>> {
    try {
      const revision = await this.manager.getRepository(CourseRevisionEntity).findOne({
        where: { id: catalogSnapshotId },
      });
      if (revision === null || revision.lifecycle !== 'ACCEPTED') return null;
      const lessons = await this.manager.getRepository(CourseRevisionLessonEntity).find({
        where: { courseRevisionId: revision.id },
        order: { stableLessonId: 'ASC' },
      });
      return { courseId: revision.courseId, catalogSnapshotId: revision.id, lessons };
    } catch {
      throw new CatalogMediaBindingUnavailableError('REPOSITORY_FAILURE');
    }
  }

  /** Locks immutable preparation source rows only after Course and receipt are retained. */
  public async lockDescribeForPreparation(
    identity: CatalogMediaBindingPreparationIdentity,
  ): Promise<CatalogMediaBindingSource> {
    const revision = await this.lockAcceptedRevision(identity.catalogSnapshotId, identity.courseId);
    if (revision.kind !== 'MINOR')
      throw new CatalogMediaBindingInvariantError('PUBLICATION_HISTORY_MISMATCH');

    const history = await this.manager.getRepository(CoursePublicationHistoryEntity).findOne({
      where: {
        id: identity.publicationHistoryId,
        courseId: revision.courseId,
        publishedRevisionId: revision.id,
        transitionKind: 'LATER_PUBLICATION',
      },
      lock: { mode: 'pessimistic_read' },
    });
    if (history === null)
      throw new CatalogMediaBindingInvariantError('PUBLICATION_HISTORY_MISMATCH');
    return this.lockMembership(revision);
  }

  private async lockAcquisitionSource(
    catalogSnapshotId: string,
  ): Promise<CatalogMediaBindingSource> {
    // The immutable owner lookup takes no lock. Course must be the first locked row.
    const hint = await this.manager.getRepository(CourseRevisionEntity).findOne({
      select: { courseId: true },
      where: { id: catalogSnapshotId },
    });
    if (hint === null) throw new CatalogMediaBindingPreconditionError('SNAPSHOT_NOT_FOUND');

    const course = await this.courses.lockById(hint.courseId);
    if (course === null) throw new CatalogMediaBindingInvariantError('COURSE_MISMATCH');
    const revision = await this.lockAcceptedRevision(catalogSnapshotId, course.id);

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

    return this.lockMembership(revision);
  }

  private async lockAcceptedRevision(
    catalogSnapshotId: string,
    courseId: string,
  ): Promise<CourseRevisionEntity> {
    const revision = await this.manager.getRepository(CourseRevisionEntity).findOne({
      where: { id: catalogSnapshotId },
      lock: { mode: 'pessimistic_write' },
    });
    if (revision === null || revision.courseId !== courseId)
      throw new CatalogMediaBindingInvariantError('COURSE_MISMATCH');
    if (revision.lifecycle !== 'ACCEPTED')
      throw new CatalogMediaBindingPreconditionError('REVISION_NOT_ACCEPTED');
    return revision;
  }

  private async lockMembership(revision: CourseRevisionEntity): Promise<CatalogMediaBindingSource> {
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
    return { courseId: revision.courseId, catalogSnapshotId: revision.id, lessons };
  }
}
