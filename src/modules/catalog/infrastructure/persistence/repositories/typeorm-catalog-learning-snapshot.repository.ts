import { EntityManager } from 'typeorm';

import {
  CatalogLearningAcquiredRevisionKey,
  CatalogLearningSnapshot,
  ResolveCatalogLearningSnapshotInput,
} from '../../../application/contracts/catalog-learning-snapshot.contracts';
import { CatalogLearningSnapshotPort } from '../../../application/interfaces/catalog-learning-snapshot.port';
import { CourseEntity } from '../entities/course.entity';
import { CourseRevisionEntity } from '../entities/course-revision.entity';
import { CourseRevisionLessonEntity } from '../entities/course-revision-lesson.entity';
import {
  CatalogLearningPublicationProofReader,
  type HasCatalogLearningPagePublicationProof,
} from './catalog-learning-publication-proof.reader';
import { CatalogLearningVisibilityReader } from './catalog-learning-visibility.reader';
import {
  type LatestCatalogPublication,
  TypeOrmEffectiveMinorRevisionRepository,
} from './typeorm-effective-minor-revision.repository';
import { CatalogLearningSnapshotPersistenceMapper } from '../mappers/catalog-learning-snapshot.persistence-mapper';
import type { Nullable } from '#shared/types/absence.types';

export class TypeOrmCatalogLearningSnapshotRepository implements CatalogLearningSnapshotPort {
  private readonly effectiveMinorRevisions: TypeOrmEffectiveMinorRevisionRepository;
  private readonly publicationProof: CatalogLearningPublicationProofReader;

  public constructor(private readonly entityManager: EntityManager) {
    this.effectiveMinorRevisions = new TypeOrmEffectiveMinorRevisionRepository(entityManager);
    this.publicationProof = new CatalogLearningPublicationProofReader(entityManager);
  }

  public resolve(
    input: ResolveCatalogLearningSnapshotInput,
  ): Promise<Nullable<CatalogLearningSnapshot>> {
    return this.resolveSnapshot(input);
  }

  /** Reuses positive publication evidence within one page and the current manager. */
  public forPage(keys: readonly CatalogLearningAcquiredRevisionKey[]): CatalogLearningSnapshotPort {
    const pageProof = this.publicationProof.forPage(keys);
    return { resolve: (input) => this.resolveSnapshot(input, pageProof) };
  }

  private async resolveSnapshot(
    input: ResolveCatalogLearningSnapshotInput,
    pageProof?: HasCatalogLearningPagePublicationProof,
  ): Promise<Nullable<CatalogLearningSnapshot>> {
    const visibility = await new CatalogLearningVisibilityReader(this.entityManager).resolve(
      input.courseId,
    );
    if (visibility === null || visibility.restriction === null) return null;
    const { course } = visibility;
    const staged =
      pageProof !== undefined &&
      visibility.hasTrustedInitialMarker &&
      course.id === input.courseId &&
      course.currentPublishedRevisionId === input.acquiredCourseRevisionId
        ? await this.effectiveMinorRevisions.lockAcquiredWithLatestPublication({
            courseId: course.id,
            acquiredCourseRevisionId: input.acquiredCourseRevisionId,
          })
        : undefined;
    const acquired =
      staged === undefined
        ? await this.entityManager.getRepository(CourseRevisionEntity).findOne({
            where: {
              id: input.acquiredCourseRevisionId,
              courseId: course.id,
              lifecycle: 'ACCEPTED',
            },
            lock: { mode: 'pessimistic_read' },
          })
        : (staged?.revision ?? null);
    if (acquired === null) return null;
    // The batch can supply a positive only after this row's original locks establish its pair.
    const hasPageProof =
      pageProof !== undefined &&
      course.id === input.courseId &&
      acquired.id === input.acquiredCourseRevisionId &&
      acquired.courseId === course.id &&
      acquired.lifecycle === 'ACCEPTED' &&
      (await pageProof({ courseId: course.id, acquiredCourseRevisionId: acquired.id }));
    if (
      !hasPageProof &&
      !(await this.publicationProof.isSealedAndPublished(course.id, acquired.id))
    )
      return null;
    const authorized = await this.resolveAuthorizedRevision(
      course,
      acquired,
      hasPageProof,
      staged?.latestPublication,
    );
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
    hasPageProof: boolean,
    latestPublication?: Nullable<LatestCatalogPublication>,
  ): Promise<Nullable<CourseRevisionEntity>> {
    if (course.currentPublishedRevisionId === null) return acquired;
    if (hasPageProof && course.currentPublishedRevisionId === acquired.id) {
      // The acquired revision is already the depth-zero selection for this lookup.
      const isCurrent =
        latestPublication === undefined
          ? await this.effectiveMinorRevisions.hasCurrentSelection(course.id, acquired.id)
          : this.effectiveMinorRevisions.matchesLockedCurrentSelection(
              course,
              acquired,
              latestPublication,
            );
      return isCurrent ? acquired : null;
    }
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
      !(await this.publicationProof.isSealedAndPublished(course.id, revision.id))
    )
      return null;
    return revision;
  }
}
