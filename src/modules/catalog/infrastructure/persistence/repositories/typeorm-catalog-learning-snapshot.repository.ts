import { EntityManager } from 'typeorm';

import {
  CatalogLearningSnapshot,
  ResolveCatalogLearningSnapshotInput,
} from '../../../application/contracts/catalog-learning-snapshot.contracts';
import { CatalogLearningSnapshotPort } from '../../../application/interfaces/catalog-learning-snapshot.port';
import { CourseEntity } from '../entities/course.entity';
import { CoursePublicationHistoryEntity } from '../entities/course-publication-history.entity';
import { CourseRevisionEntity } from '../entities/course-revision.entity';
import { CourseRevisionLessonEntity } from '../entities/course-revision-lesson.entity';
import { CatalogLearningVisibilityReader } from './catalog-learning-visibility.reader';
import { TypeOrmEffectiveMinorRevisionRepository } from './typeorm-effective-minor-revision.repository';
import { CatalogLearningSnapshotPersistenceMapper } from '../mappers/catalog-learning-snapshot.persistence-mapper';
import type { Nullable } from '#shared/types/absence.types';

export class TypeOrmCatalogLearningSnapshotRepository implements CatalogLearningSnapshotPort {
  private readonly effectiveMinorRevisions: TypeOrmEffectiveMinorRevisionRepository;

  public constructor(private readonly entityManager: EntityManager) {
    this.effectiveMinorRevisions = new TypeOrmEffectiveMinorRevisionRepository(entityManager);
  }

  public async resolve(
    input: ResolveCatalogLearningSnapshotInput,
  ): Promise<Nullable<CatalogLearningSnapshot>> {
    const visibility = await new CatalogLearningVisibilityReader(this.entityManager).resolve(
      input.courseId,
    );
    if (visibility === null || visibility.restriction === null) return null;
    const { course } = visibility;
    const acquired = await this.entityManager.getRepository(CourseRevisionEntity).findOne({
      where: { id: input.acquiredCourseRevisionId, courseId: course.id, lifecycle: 'ACCEPTED' },
      lock: { mode: 'pessimistic_read' },
    });
    if (
      acquired === null ||
      !(await this.isSealed(acquired.id)) ||
      !(await this.wasPublished(course.id, acquired.id))
    )
      return null;
    const authorized = await this.resolveAuthorizedRevision(course, acquired);
    if (authorized === null) return null;
    const lessons = await this.entityManager.getRepository(CourseRevisionLessonEntity).find({
      where: { courseRevisionId: authorized.id },
      order: { order: 'ASC', id: 'ASC' },
      lock: { mode: 'pessimistic_read' },
    });
    return CatalogLearningSnapshotPersistenceMapper.toContract({
      acquiredRevision: acquired,
      authorizedRevision: authorized,
      course,
      lessons,
      restriction: visibility.restriction,
    });
  }

  private async resolveAuthorizedRevision(
    course: CourseEntity,
    acquired: CourseRevisionEntity,
  ): Promise<Nullable<CourseRevisionEntity>> {
    if (course.currentPublishedRevisionId === null) return acquired;
    const effective = await this.effectiveMinorRevisions.resolveIfAvailable({
      acquiredRevisionId: acquired.id,
      currentPublishedRevisionId: course.currentPublishedRevisionId,
    });
    if (effective === null) return null;
    if (effective.effectiveRevisionId === acquired.id) return acquired;
    const revision = await this.entityManager.getRepository(CourseRevisionEntity).findOne({
      where: { id: effective.effectiveRevisionId, courseId: course.id, lifecycle: 'ACCEPTED' },
      lock: { mode: 'pessimistic_read' },
    });
    if (
      revision === null ||
      !(await this.isSealed(revision.id)) ||
      !(await this.wasPublished(course.id, revision.id))
    )
      return null;
    return revision;
  }

  private async isSealed(revisionId: string): Promise<boolean> {
    const options = this.entityManager.connection.options;
    const schema = options.type === 'postgres' ? options.schema : undefined;
    if (typeof schema !== 'string')
      throw new Error('Catalog snapshots require a PostgreSQL schema.');
    return (
      (
        await this.entityManager.query(
          `SELECT 1 FROM "${schema}".catalog_course_revision_membership_seals WHERE course_revision_id = $1`,
          [revisionId],
        )
      ).length === 1
    );
  }

  private async wasPublished(courseId: string, revisionId: string): Promise<boolean> {
    return (
      (await this.entityManager
        .getRepository(CoursePublicationHistoryEntity)
        .count({ where: { courseId, publishedRevisionId: revisionId } })) > 0
    );
  }
}
