import { randomUUID } from 'node:crypto';

import { EntityManager } from 'typeorm';

import {
  CreateCourseCommand,
  PublishInitialRevisionCommand,
  ReplaceInitialCandidateCommand,
  PublishInitialRevisionOutcome,
  ReviewInitialRevisionCommand,
  ReviewInitialRevisionOutcome,
  SubmitInitialRevisionCommand,
  SubmitInitialRevisionOutcome,
} from '../../../application/contracts/catalog-authoring.contracts';
import {
  CatalogAuthoringRepositoryPort,
  ReplaceInitialCandidateResult,
} from '../../../application/interfaces/catalog.ports';
import {
  AuthorCourse,
  CatalogAuthoredSnapshot,
  CoursePublication,
  RevisionLifecycle,
} from '../../../domain/catalog.types';
import { CourseEntity } from '../entities/course.entity';
import { CoursePublicationHistoryEntity } from '../entities/course-publication-history.entity';
import { CoursePublicListingEntity } from '../entities/course-public-listing.entity';
import { CourseRevisionEntity } from '../entities/course-revision.entity';
import { CourseRevisionLessonEntity } from '../entities/course-revision-lesson.entity';
import { AuthorCoursePersistenceMapper } from '../mappers/author-course.persistence-mapper';
import { CoursePublicationHistoryPersistenceMapper } from '../mappers/course-publication-history.persistence-mapper';
import { Nullable } from '#shared/types/absence.types';

export class TypeOrmCatalogAuthoringRepository implements CatalogAuthoringRepositoryPort {
  public constructor(private readonly entityManager: EntityManager) {}

  public async createInitial(command: CreateCourseCommand): Promise<AuthorCourse> {
    const courses = this.entityManager.getRepository(CourseEntity);
    const course = await courses.save(
      courses.create({
        ownerId: command.actorId,
        currentInitialCandidateId: null,
        currentPublishedRevisionId: null,
        courseVersion: 0,
      }),
    );
    const revision = await this.createInitialRevision(course.id, 1, 1, command.snapshot);
    course.currentInitialCandidateId = revision.id;
    return AuthorCoursePersistenceMapper.toDomain(await courses.save(course));
  }

  public async replaceInitial(
    command: ReplaceInitialCandidateCommand,
  ): Promise<ReplaceInitialCandidateResult> {
    const revisionId = command.revisionId.toLowerCase();
    const courses = this.entityManager.getRepository(CourseEntity);
    const course = await courses.findOne({
      where: { id: command.courseId },
      lock: { mode: 'pessimistic_write' },
    });
    if (course === null) return { kind: 'course_not_found' };
    if (course.ownerId !== command.actorId) return { kind: 'not_owner' };
    if (course.currentPublishedRevisionId !== null) return { kind: 'initial_candidate_superseded' };
    if (course.currentInitialCandidateId !== revisionId) {
      const revision = await this.entityManager.getRepository(CourseRevisionEntity).findOneBy({
        id: revisionId,
        courseId: course.id,
      });
      return revision === null
        ? { kind: 'revision_not_found' }
        : { kind: 'initial_candidate_superseded' };
    }
    const revisions = this.entityManager.getRepository(CourseRevisionEntity);
    const current = await revisions.findOne({
      where: { id: revisionId, courseId: course.id },
      lock: { mode: 'pessimistic_write' },
    });
    if (current === null) return { kind: 'revision_not_found' };
    if (current.lifecycle !== 'DRAFT' && current.lifecycle !== 'RETURNED') {
      return { kind: 'initial_candidate_superseded' };
    }
    current.lifecycle = 'SUPERSEDED';
    await revisions.save(current);
    const replacement = await this.createInitialRevision(
      course.id,
      current.revisionNumber + 1,
      current.initialGeneration + 1,
      command.snapshot,
    );
    course.currentInitialCandidateId = replacement.id;
    return {
      kind: 'replaced',
      course: AuthorCoursePersistenceMapper.toDomain(await courses.save(course)),
    };
  }

  public async submitInitial(
    command: SubmitInitialRevisionCommand,
  ): Promise<SubmitInitialRevisionOutcome> {
    const course = await this.lockCourse(command.courseId);
    if (course === null) return { kind: 'course_not_found' };
    if (course.ownerId !== command.actorId) return { kind: 'not_owner' };
    const revision = await this.lockRevisionForCurrentInitial(course, command.revisionId);
    if (revision.kind === 'missing') return { kind: 'revision_not_found' };
    if (revision.kind === 'not_current') return { kind: 'revision_not_current_draft' };
    if (course.currentPublishedRevisionId !== null || revision.entity.lifecycle !== 'DRAFT') {
      return { kind: 'revision_not_current_draft' };
    }
    revision.entity.lifecycle = 'SUBMITTED';
    revision.entity.submittedById = command.actorId;
    revision.entity.submittedAt = new Date();
    return {
      kind: 'submitted',
      revision: this.toLifecycle(await this.saveRevision(revision.entity), course),
    };
  }

  public async reviewInitial(
    command: ReviewInitialRevisionCommand,
  ): Promise<ReviewInitialRevisionOutcome> {
    const course = await this.lockCourse(command.courseId);
    if (course === null) return { kind: 'course_not_found' };
    if (course.ownerId === command.actorId) return { kind: 'self_review_forbidden' };
    const revision = await this.lockRevisionForCurrentInitial(course, command.revisionId);
    if (revision.kind === 'missing') return { kind: 'revision_not_found' };
    if (revision.kind === 'not_current') return { kind: 'revision_not_current_submitted' };
    if (course.currentPublishedRevisionId !== null || revision.entity.lifecycle !== 'SUBMITTED') {
      return { kind: 'revision_not_current_submitted' };
    }
    if (revision.entity.reviewedSourceRevisionId !== null) return { kind: 'stale_source' };

    revision.entity.reviewedById = command.actorId;
    revision.entity.reviewedAt = new Date();
    revision.entity.reviewReason = command.reason;
    revision.entity.reviewedCourseVersion = course.courseVersion;
    revision.entity.resolvedClassification =
      command.decision === 'ACCEPT' ? command.resolvedClassification : null;
    revision.entity.lifecycle = command.decision === 'ACCEPT' ? 'ACCEPTED' : 'RETURNED';
    return {
      kind: 'reviewed',
      revision: this.toLifecycle(await this.saveRevision(revision.entity), course),
    };
  }

  public async publishInitial(
    command: PublishInitialRevisionCommand,
  ): Promise<PublishInitialRevisionOutcome> {
    const course = await this.lockCourse(command.courseId);
    if (course === null) return { kind: 'course_not_found' };
    const revision = await this.lockRevisionForCurrentInitial(course, command.revisionId);
    if (revision.kind === 'missing') return { kind: 'revision_not_found' };
    if (revision.kind === 'not_current') return { kind: 'revision_not_current_accepted' };
    if (
      course.currentPublishedRevisionId !== null ||
      revision.entity.lifecycle !== 'ACCEPTED' ||
      revision.entity.reviewedSourceRevisionId !== null
    ) {
      return { kind: 'revision_not_current_accepted' };
    }
    if (
      command.expectedCourseVersion !== course.courseVersion ||
      revision.entity.reviewedCourseVersion !== course.courseVersion
    ) {
      return { kind: 'stale_course_version' };
    }

    const previousPublishedRevisionId = course.currentPublishedRevisionId;
    course.currentPublishedRevisionId = revision.entity.id;
    course.currentInitialCandidateId = null;
    course.courseVersion += 1;
    const persistedCourse = await this.entityManager.getRepository(CourseEntity).save(course);
    const histories = this.entityManager.getRepository(CoursePublicationHistoryEntity);
    const history = await histories.save(
      histories.create({
        courseId: persistedCourse.id,
        publishedRevisionId: revision.entity.id,
        previousPublishedRevisionId,
        publishedById: command.actorId,
        courseVersion: persistedCourse.courseVersion,
      }),
    );
    await this.entityManager.getRepository(CoursePublicListingEntity).insert({
      courseId: persistedCourse.id,
      publicationHistoryId: history.id,
    });
    return {
      kind: 'published',
      publication: CoursePublicationHistoryPersistenceMapper.toDomain(history),
    };
  }

  private async createInitialRevision(
    courseId: string,
    revisionNumber: number,
    initialGeneration: number,
    snapshot: CatalogAuthoredSnapshot,
  ): Promise<CourseRevisionEntity> {
    const revisions = this.entityManager.getRepository(CourseRevisionEntity);
    const revision = await revisions.save(
      revisions.create({
        courseId,
        revisionNumber,
        initialGeneration,
        kind: 'INITIAL',
        lifecycle: 'DRAFT',
        title: snapshot.title,
        description: snapshot.description,
        priceAmount: snapshot.priceAmount,
        priceCurrency: snapshot.priceCurrency,
      }),
    );
    const lessons = this.entityManager.getRepository(CourseRevisionLessonEntity);
    await lessons.save(
      snapshot.lessons.map((lesson) =>
        lessons.create({
          courseRevisionId: revision.id,
          stableLessonId: randomUUID(),
          title: lesson.title,
          order: lesson.order,
          contentProvenanceId: lesson.contentProvenanceId,
        }),
      ),
    );
    return revision;
  }

  private async lockCourse(courseId: string): Promise<Nullable<CourseEntity>> {
    return this.entityManager.getRepository(CourseEntity).findOne({
      where: { id: courseId },
      lock: { mode: 'pessimistic_write' },
    });
  }

  private async lockRevisionForCurrentInitial(
    course: CourseEntity,
    revisionId: string,
  ): Promise<LockedInitialRevision> {
    const normalizedRevisionId = revisionId.toLowerCase();
    const revisions = this.entityManager.getRepository(CourseRevisionEntity);
    if (course.currentInitialCandidateId !== normalizedRevisionId) {
      const found = await revisions.findOneBy({ id: normalizedRevisionId, courseId: course.id });
      return found === null ? { kind: 'missing' } : { kind: 'not_current' };
    }
    const current = await revisions.findOne({
      where: { id: normalizedRevisionId, courseId: course.id },
      lock: { mode: 'pessimistic_write' },
    });
    return current === null ? { kind: 'missing' } : { kind: 'current', entity: current };
  }

  private async saveRevision(revision: CourseRevisionEntity): Promise<CourseRevisionEntity> {
    return this.entityManager.getRepository(CourseRevisionEntity).save(revision);
  }

  private toLifecycle(revision: CourseRevisionEntity, course: CourseEntity): RevisionLifecycle {
    return {
      courseId: course.id,
      revisionId: revision.id,
      lifecycle: revision.lifecycle,
      courseVersion: course.courseVersion,
      submittedAt: revision.submittedAt,
      reviewedAt: revision.reviewedAt,
      resolvedClassification: revision.resolvedClassification,
    };
  }
}

type LockedInitialRevision =
  | { readonly kind: 'missing' }
  | { readonly kind: 'not_current' }
  | { readonly kind: 'current'; readonly entity: CourseRevisionEntity };
