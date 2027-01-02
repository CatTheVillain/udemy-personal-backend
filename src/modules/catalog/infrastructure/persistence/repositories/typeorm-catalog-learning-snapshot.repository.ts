import { EntityManager, type SelectQueryBuilder } from 'typeorm';

import type {
  CatalogLearningAcquiredRevisionKey,
  CatalogLearningListSnapshot,
  CatalogLearningSnapshot,
  ResolveCatalogLearningSnapshotInput,
} from '../../../application/contracts/catalog-learning-snapshot.contracts';
import type {
  CatalogLearningListSnapshotPort,
  CatalogLearningSnapshotPort,
} from '../../../application/interfaces/catalog-learning-snapshot.port';
import { CourseRevisionEntity } from '../entities/course-revision.entity';
import { CourseRevisionLessonEntity } from '../entities/course-revision-lesson.entity';
import {
  CatalogLearningPublicationProofReader,
  type HasCatalogLearningPagePublicationProof,
} from './catalog-learning-publication-proof.reader';
import {
  CatalogLearningVisibilityReader,
  type CatalogLearningVisibilityContext,
} from './catalog-learning-visibility.reader';
import {
  type LatestCatalogPublication,
  TypeOrmEffectiveMinorRevisionRepository,
} from './typeorm-effective-minor-revision.repository';
import {
  CatalogLearningSnapshotPersistenceMapper,
  type CatalogLearningSnapshotAuthority,
} from '../mappers/catalog-learning-snapshot.persistence-mapper';
import type {
  CatalogLearningAcquiredRevision,
  CatalogLearningCourse,
  CatalogLearningLessonMembership,
  CatalogLearningProjection,
  CatalogLearningSelectedRevision,
} from '../read-models/catalog-learning-projection.read-model';
import type { Nullable, Optional } from '#shared/types/absence.types';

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
    return this.resolveFullSnapshot(input);
  }

  /** Reuses positive publication evidence within one page and the current manager. */
  public forPage(keys: readonly CatalogLearningAcquiredRevisionKey[]): CatalogLearningSnapshotPort {
    const pageProof = this.publicationProof.forPage(keys);
    return { resolve: (input) => this.resolveFullSnapshot(input, pageProof) };
  }

  /** Reads the same locked authority with only the membership needed by My Learning. */
  public resolveList(
    input: ResolveCatalogLearningSnapshotInput,
  ): Promise<Nullable<CatalogLearningListSnapshot>> {
    return this.resolveListSnapshot(input);
  }

  /** Binds the narrow list reads to a single page's lazy proof. */
  public forListPage(
    keys: readonly CatalogLearningAcquiredRevisionKey[],
  ): CatalogLearningListSnapshotPort {
    const pageProof = this.publicationProof.forPage(keys);
    return { resolve: (input) => this.resolveListSnapshot(input, pageProof) };
  }

  private async resolveFullSnapshot(
    input: ResolveCatalogLearningSnapshotInput,
    pageProof?: HasCatalogLearningPagePublicationProof,
  ): Promise<Nullable<CatalogLearningSnapshot>> {
    const visibility = await new CatalogLearningVisibilityReader(this.entityManager).resolve(
      input.courseId,
    );
    const authority = await this.resolveSnapshotAuthority(input, visibility, 'FULL', pageProof);
    if (authority === null) return null;
    const lessons = await this.lockedLessons(authority.authorizedRevision.id).getMany();
    return CatalogLearningSnapshotPersistenceMapper.toContract(authority, lessons);
  }

  private async resolveListSnapshot(
    input: ResolveCatalogLearningSnapshotInput,
    pageProof?: HasCatalogLearningPagePublicationProof,
  ): Promise<Nullable<CatalogLearningListSnapshot>> {
    const visibility = await new CatalogLearningVisibilityReader(this.entityManager).resolveList(
      input.courseId,
    );
    const authority = await this.resolveSnapshotAuthority(input, visibility, 'LIST', pageProof);
    if (authority === null) return null;
    // Retain every lesson row lock in snapshot order even when restriction does not use membership.
    const lessons = await this.lockedLessons(authority.authorizedRevision.id)
      .select('CourseRevisionLessonEntity.stableLessonId', 'stableLessonId')
      .getRawMany<CatalogLearningLessonMembership>();
    return CatalogLearningSnapshotPersistenceMapper.toListContract(authority, lessons);
  }

  private async resolveSnapshotAuthority<TCourse extends CatalogLearningCourse>(
    input: ResolveCatalogLearningSnapshotInput,
    visibility: Nullable<CatalogLearningVisibilityContext<TCourse>>,
    projection: CatalogLearningProjection,
    pageProof?: HasCatalogLearningPagePublicationProof,
  ): Promise<Nullable<CatalogLearningSnapshotAuthority<TCourse>>> {
    if (visibility === null || visibility.restriction === null) return null;
    const { course } = visibility;
    const staged =
      pageProof !== undefined &&
      visibility.hasTrustedInitialMarker &&
      course.id === input.courseId &&
      course.currentPublishedRevisionId === input.acquiredCourseRevisionId
        ? await this.effectiveMinorRevisions.lockAcquiredWithLatestPublication(
            { courseId: course.id, acquiredCourseRevisionId: input.acquiredCourseRevisionId },
            projection,
          )
        : undefined;
    const acquired =
      staged === undefined
        ? await this.lockAcquiredRevision(course.id, input.acquiredCourseRevisionId, projection)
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
      projection,
    );
    if (authorized === null) return null;
    return {
      acquiredRevisionId: acquired.id,
      authorizedRevision: authorized,
      course,
      restriction: visibility.restriction,
    };
  }

  private async resolveAuthorizedRevision(
    course: CatalogLearningCourse,
    acquired: CatalogLearningAcquiredRevision,
    hasPageProof: boolean,
    latestPublication: Optional<Nullable<LatestCatalogPublication>>,
    projection: CatalogLearningProjection,
  ): Promise<Nullable<CatalogLearningSelectedRevision>> {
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
    const revision = await this.lockSelectedRevision(
      course.id,
      effective.effectiveRevisionId,
      projection,
    );
    if (
      revision === null ||
      !(await this.publicationProof.isSealedAndPublished(course.id, revision.id))
    )
      return null;
    return revision;
  }

  private async lockAcquiredRevision(
    courseId: string,
    revisionId: string,
    projection: CatalogLearningProjection,
  ): Promise<Nullable<CatalogLearningAcquiredRevision>> {
    const lookup = this.lockedAcceptedRevision(courseId, revisionId);
    if (projection === 'FULL') return lookup.getOne();
    const row = await lookup
      .select('CourseRevisionEntity.id', 'id')
      .addSelect('CourseRevisionEntity.kind', 'kind')
      .addSelect('CourseRevisionEntity.courseId', 'courseId')
      .addSelect('CourseRevisionEntity.lifecycle', 'lifecycle')
      .getRawOne<CatalogLearningAcquiredRevision>();
    return row ?? null;
  }

  private async lockSelectedRevision(
    courseId: string,
    revisionId: string,
    projection: CatalogLearningProjection,
  ): Promise<Nullable<CatalogLearningSelectedRevision>> {
    const lookup = this.lockedAcceptedRevision(courseId, revisionId);
    if (projection === 'FULL') return lookup.getOne();
    const row = await lookup
      .select('CourseRevisionEntity.id', 'id')
      .addSelect('CourseRevisionEntity.kind', 'kind')
      .getRawOne<CatalogLearningSelectedRevision>();
    return row ?? null;
  }

  private lockedAcceptedRevision(
    courseId: string,
    id: string,
  ): SelectQueryBuilder<CourseRevisionEntity> {
    return this.entityManager
      .getRepository(CourseRevisionEntity)
      .createQueryBuilder('CourseRevisionEntity')
      .setFindOptions({
        where: { id, courseId, lifecycle: 'ACCEPTED' },
        lock: { mode: 'pessimistic_read' },
        take: 1,
      });
  }

  private lockedLessons(revisionId: string): SelectQueryBuilder<CourseRevisionLessonEntity> {
    return this.entityManager
      .getRepository(CourseRevisionLessonEntity)
      .createQueryBuilder('CourseRevisionLessonEntity')
      .setFindOptions({
        where: { courseRevisionId: revisionId },
        order: { order: 'ASC', id: 'ASC' },
        lock: { mode: 'pessimistic_read' },
      });
  }
}
