import { randomUUID } from 'node:crypto';

import { EntityManager } from 'typeorm';

import {
  CreateCourseCommand,
  ChangePublicVisibilityCommand,
  ChangePublicVisibilityOutcome,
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
  CatalogPublicVisibilityRepositoryPort,
  ReplaceInitialCandidateResult,
} from '../../../application/interfaces/catalog.ports';
import {
  AuthorCourse,
  CatalogAuthoredSnapshot,
  CoursePublication,
  RevisionLifecycle,
  CatalogListingReason,
  CatalogListingState,
  CatalogRestrictionReason,
  CatalogRestrictionScope,
  CatalogVisibilityAction,
  PublicVisibility,
} from '../../../domain/catalog.types';
import { CourseEntity } from '../entities/course.entity';
import { CoursePublicationHistoryEntity } from '../entities/course-publication-history.entity';
import { CoursePublicListingEntity } from '../entities/course-public-listing.entity';
import { CourseRevisionEntity } from '../entities/course-revision.entity';
import { CourseRevisionLessonEntity } from '../entities/course-revision-lesson.entity';
import { CoursePublicVisibilityEventAffectedLessonEntity } from '../entities/course-public-visibility-event-affected-lesson.entity';
import { CoursePublicVisibilityEventEntity } from '../entities/course-public-visibility-event.entity';
import { CoursePublicVisibilityStateEntity } from '../entities/course-public-visibility-state.entity';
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
    await this.entityManager.getRepository(CoursePublicVisibilityStateEntity).insert({
      courseId: persistedCourse.id,
      listingState: 'LISTED',
      listingReason: 'NONE',
      restrictionScope: 'NONE',
      restrictionReason: 'NONE',
      courseVersion: persistedCourse.courseVersion,
      currentEventId: null,
      markerHistoryId: history.id,
      sourceKind: 'INITIAL_MARKER',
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

type VisibilityChangedTransition = {
  readonly kind: 'changed';
  readonly listingState: CatalogListingState;
  readonly listingReason: CatalogListingReason;
  readonly restrictionScope: CatalogRestrictionScope;
  readonly restrictionReason: CatalogRestrictionReason;
  readonly affectedStableLessonIds: readonly string[];
};

type VisibilityTransitionResult =
  | VisibilityChangedTransition
  | { readonly kind: 'visibility_no_state_change' }
  | { readonly kind: 'visibility_restriction_not_active' }
  | { readonly kind: 'visibility_affected_lessons_invalid' };

function sameStableLessonSet(first: readonly string[], second: readonly string[]): boolean {
  if (first.length !== second.length) return false;
  const firstSet = new Set(first);
  return second.every((stableLessonId) => firstSet.has(stableLessonId));
}

export class TypeOrmCatalogPublicVisibilityRepository implements CatalogPublicVisibilityRepositoryPort {
  public constructor(private readonly entityManager: EntityManager) {}

  public async change(
    command: ChangePublicVisibilityCommand,
  ): Promise<ChangePublicVisibilityOutcome> {
    const course = await this.entityManager.getRepository(CourseEntity).findOne({
      where: { id: command.courseId },
      lock: { mode: 'pessimistic_write' },
    });
    if (course === null) return { kind: 'course_not_found' };
    if (command.expectedCourseVersion !== course.courseVersion)
      return { kind: 'stale_course_version' };
    if (course.currentPublishedRevisionId === null) return { kind: 'visibility_state_unconfirmed' };
    const revision = await this.entityManager.getRepository(CourseRevisionEntity).findOne({
      where: { id: course.currentPublishedRevisionId, courseId: course.id },
      lock: { mode: 'pessimistic_write' },
    });
    if (revision === null) return { kind: 'visibility_state_unconfirmed' };
    const memberships = await this.entityManager.getRepository(CourseRevisionLessonEntity).find({
      where: { courseRevisionId: revision.id },
      lock: { mode: 'pessimistic_read' },
    });
    const state = await this.entityManager
      .getRepository(CoursePublicVisibilityStateEntity)
      .findOne({
        where: { courseId: course.id },
        lock: { mode: 'pessimistic_write' },
      });
    if (state === null) return { kind: 'visibility_state_unconfirmed' };
    const affected = await this.affected(state);
    const result = this.transition(
      state,
      command,
      memberships.map((row) => row.stableLessonId),
      affected,
    );
    if (result.kind !== 'changed') return result;
    course.courseVersion += 1;
    const savedCourse = await this.entityManager.getRepository(CourseEntity).save(course);
    const event = await this.entityManager.getRepository(CoursePublicVisibilityEventEntity).save({
      courseId: course.id,
      actorId: command.actorId,
      action: command.action,
      beforeListingState: state.listingState,
      beforeListingReason: state.listingReason,
      beforeRestrictionScope: state.restrictionScope,
      beforeRestrictionReason: state.restrictionReason,
      afterListingState: result.listingState,
      afterListingReason: result.listingReason,
      afterRestrictionScope: result.restrictionScope,
      afterRestrictionReason: result.restrictionReason,
      expectedCourseVersion: command.expectedCourseVersion,
      resultingCourseVersion: savedCourse.courseVersion,
      affectedLessonCount: result.ids.length,
      commandRestrictionReason: command.restrictionReason,
    });
    await this.entityManager
      .getRepository(CoursePublicVisibilityEventAffectedLessonEntity)
      .insert(result.ids.map((stableLessonId) => ({ eventId: event.id, stableLessonId })));
    state.listingState = result.listingState;
    state.listingReason = result.listingReason;
    state.restrictionScope = result.restrictionScope;
    state.restrictionReason = result.restrictionReason;
    state.courseVersion = savedCourse.courseVersion;
    state.currentEventId = event.id;
    state.markerHistoryId = null;
    state.sourceKind = 'MODERATION_EVENT';
    await this.entityManager.getRepository(CoursePublicVisibilityStateEntity).save(state);
    return {
      kind: 'visibility_changed',
      visibility: {
        courseId: course.id,
        courseVersion: savedCourse.courseVersion,
        listingState: state.listingState,
        restrictionScope: state.restrictionScope,
        action: command.action,
      },
    };
  }

  private transition(
    state: CoursePublicVisibilityStateEntity,
    command: ChangePublicVisibilityCommand,
    memberIds: readonly string[],
    affected: readonly string[],
  ): Transition {
    const changed = (
      listingState: CatalogListingState,
      listingReason: CatalogListingReason,
      restrictionScope: CatalogRestrictionScope,
      restrictionReason: CatalogRestrictionReason,
      ids: readonly string[],
    ): Changed => ({
      kind: 'changed',
      listingState,
      listingReason,
      restrictionScope,
      restrictionReason,
      ids,
    });
    if (command.action === 'UNLIST')
      return state.listingState === 'UNLISTED'
        ? { kind: 'visibility_no_state_change' }
        : changed(
            'UNLISTED',
            'OUTDATED',
            state.restrictionScope,
            state.restrictionReason,
            affected,
          );
    if (command.action === 'RELIST')
      return state.listingState === 'LISTED'
        ? { kind: 'visibility_no_state_change' }
        : changed('LISTED', 'NONE', state.restrictionScope, state.restrictionReason, affected);
    if (command.action === 'RESTORE_RESTRICTION')
      return state.restrictionScope === 'NONE'
        ? { kind: 'visibility_restriction_not_active' }
        : changed(state.listingState, state.listingReason, 'NONE', 'NONE', []);
    if (command.action === 'RESTRICT_WHOLE_COURSE')
      return state.restrictionScope === 'WHOLE_COURSE' &&
        state.restrictionReason === command.restrictionReason
        ? { kind: 'visibility_no_state_change' }
        : changed(
            state.listingState,
            state.listingReason,
            'WHOLE_COURSE',
            command.restrictionReason ?? 'NONE',
            [],
          );
    const ids = command.affectedStableLessonIds;
    if (
      ids.length === 0 ||
      new Set(ids).size !== ids.length ||
      !ids.every((id) => memberIds.includes(id))
    )
      return { kind: 'visibility_affected_lessons_invalid' };
    if (
      state.restrictionScope === 'AFFECTED_LESSONS' &&
      state.restrictionReason === command.restrictionReason &&
      sameSet(affected, ids)
    )
      return { kind: 'visibility_no_state_change' };
    return changed(
      state.listingState,
      state.listingReason,
      'AFFECTED_LESSONS',
      command.restrictionReason ?? 'NONE',
      ids,
    );
  }

  private async affected(state: CoursePublicVisibilityStateEntity): Promise<readonly string[]> {
    if (state.currentEventId === null) return [];
    const rows = await this.entityManager
      .getRepository(CoursePublicVisibilityEventAffectedLessonEntity)
      .find({ where: { eventId: state.currentEventId } });
    return rows.map((row) => row.stableLessonId);
  }
}

type Changed = {
  readonly kind: 'changed';
  readonly listingState: CatalogListingState;
  readonly listingReason: CatalogListingReason;
  readonly restrictionScope: CatalogRestrictionScope;
  readonly restrictionReason: CatalogRestrictionReason;
  readonly ids: readonly string[];
};
type Transition =
  | Changed
  | { readonly kind: 'visibility_no_state_change' }
  | { readonly kind: 'visibility_restriction_not_active' }
  | { readonly kind: 'visibility_affected_lessons_invalid' };
function sameSet(first: readonly string[], second: readonly string[]): boolean {
  return first.length === second.length && second.every((item) => first.includes(item));
}
