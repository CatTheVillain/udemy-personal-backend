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
  RequestLaterRevisionCommand,
  RequestLaterRevisionOutcome,
  SubmitLaterRevisionCommand,
  SubmitLaterRevisionOutcome,
  ReviewLaterRevisionCommand,
  ReviewLaterRevisionOutcome,
  PublishLaterRevisionCommand,
  PublishLaterRevisionOutcome,
  RollbackMinorCorrectionCommand,
  RollbackMinorCorrectionOutcome,
} from '../../../application/contracts/catalog-authoring.contracts';
import {
  CatalogAuthoringRepositoryPort,
  CatalogPublicVisibilityRepositoryPort,
  ReplaceInitialCandidateResult,
} from '../../../application/interfaces/catalog.ports';
import {
  AuthorCourse,
  CatalogAuthoredSnapshot,
  CatalogLaterAuthoredSnapshot,
  CoursePublication,
  RevisionLifecycle,
  CatalogListingReason,
  CatalogListingState,
  CatalogRestrictionReason,
  CatalogRestrictionScope,
  CatalogVisibilityAction,
  CatalogReviewClassification,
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
    if (current.initialGeneration === null) return { kind: 'initial_candidate_superseded' };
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
    const revision = await this.lockLaterRevision(course, command.revisionId);
    if (revision === null) return { kind: 'revision_not_found' };
    if (revision.kind !== 'INITIAL') return this.submitLaterLocked(course, command, revision);
    if (
      course.currentPublishedRevisionId !== null ||
      course.currentInitialCandidateId !== revision.id ||
      revision.lifecycle !== 'DRAFT'
    ) {
      return { kind: 'revision_not_current_draft' };
    }
    revision.lifecycle = 'SUBMITTED';
    revision.submittedById = command.actorId;
    revision.submittedAt = new Date();
    return {
      kind: 'submitted',
      revision: this.toLifecycle(await this.saveRevision(revision), course),
    };
  }

  public async reviewInitial(
    command: ReviewInitialRevisionCommand,
  ): Promise<ReviewInitialRevisionOutcome> {
    const course = await this.lockCourse(command.courseId);
    if (course === null) return { kind: 'course_not_found' };
    if (course.ownerId === command.actorId) return { kind: 'self_review_forbidden' };
    const revision = await this.lockLaterRevision(course, command.revisionId);
    if (revision === null) return { kind: 'revision_not_found' };
    if (revision.kind !== 'INITIAL') return this.reviewLaterLocked(course, command, revision);
    if (
      course.currentPublishedRevisionId !== null ||
      course.currentInitialCandidateId !== revision.id ||
      revision.lifecycle !== 'SUBMITTED'
    ) {
      return { kind: 'revision_not_current_submitted' };
    }
    if (revision.reviewedSourceRevisionId !== null) return { kind: 'stale_source' };

    revision.reviewedById = command.actorId;
    revision.reviewedAt = new Date();
    revision.reviewReason = command.reason;
    revision.reviewedCourseVersion = course.courseVersion;
    revision.resolvedClassification =
      command.decision === 'ACCEPT' ? command.resolvedClassification : null;
    revision.lifecycle = command.decision === 'ACCEPT' ? 'ACCEPTED' : 'RETURNED';
    return {
      kind: 'reviewed',
      revision: this.toLifecycle(await this.saveRevision(revision), course),
    };
  }

  public async publishInitial(
    command: PublishInitialRevisionCommand,
  ): Promise<PublishInitialRevisionOutcome> {
    const course = await this.lockCourse(command.courseId);
    if (course === null) return { kind: 'course_not_found' };
    const revision = await this.lockLaterRevision(course, command.revisionId);
    if (revision === null) return { kind: 'revision_not_found' };
    if (revision.kind !== 'INITIAL') return this.publishLaterLocked(course, command, revision);
    if (
      course.currentPublishedRevisionId !== null ||
      course.currentInitialCandidateId !== revision.id ||
      revision.lifecycle !== 'ACCEPTED' ||
      revision.reviewedSourceRevisionId !== null
    ) {
      return { kind: 'revision_not_current_accepted' };
    }
    if (
      command.expectedCourseVersion !== course.courseVersion ||
      revision.reviewedCourseVersion !== course.courseVersion
    ) {
      return { kind: 'stale_course_version' };
    }

    const previousPublishedRevisionId = course.currentPublishedRevisionId;
    course.currentPublishedRevisionId = revision.id;
    course.currentInitialCandidateId = null;
    course.courseVersion += 1;
    const persistedCourse = await this.entityManager.getRepository(CourseEntity).save(course);
    const histories = this.entityManager.getRepository(CoursePublicationHistoryEntity);
    const history = await histories.save(
      histories.create({
        courseId: persistedCourse.id,
        publishedRevisionId: revision.id,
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

  /** Creates a sealed, source-bound later snapshot without changing the published pointer. */
  public async requestLater(
    command: RequestLaterRevisionCommand,
  ): Promise<RequestLaterRevisionOutcome> {
    const course = await this.lockCourse(command.courseId);
    if (course === null) return { kind: 'course_not_found' };
    if (course.ownerId !== command.actorId) return { kind: 'not_owner' };
    if (course.currentPublishedRevisionId === null) return { kind: 'stale_source' };
    if (course.currentPublishedRevisionId !== command.basePublishedRevisionId.toLowerCase()) {
      return { kind: 'stale_source' };
    }
    const source = await this.entityManager.getRepository(CourseRevisionEntity).findOne({
      where: { id: course.currentPublishedRevisionId, courseId: course.id },
      lock: { mode: 'pessimistic_write' },
    });
    if (source === null || source.lifecycle !== 'ACCEPTED') return { kind: 'stale_source' };
    const latest = await this.entityManager.getRepository(CourseRevisionEntity).findOne({
      where: { courseId: course.id },
      order: { revisionNumber: 'DESC' },
      lock: { mode: 'pessimistic_read' },
    });
    if (latest === null) return { kind: 'stale_source' };
    const revision = await this.createLaterRevision(
      course,
      source,
      latest.revisionNumber + 1,
      command.snapshot,
    );
    if (revision === null) return { kind: 'stale_source' };
    return { kind: 'requested', revision: this.toLifecycle(revision, course) };
  }

  public async submitLater(
    command: SubmitLaterRevisionCommand,
  ): Promise<SubmitLaterRevisionOutcome> {
    const course = await this.lockCourse(command.courseId);
    if (course === null) return { kind: 'course_not_found' };
    if (course.ownerId !== command.actorId) return { kind: 'not_owner' };
    const revision = await this.lockLaterRevision(course, command.revisionId);
    if (revision === null) return { kind: 'revision_not_found' };
    return this.submitLaterLocked(course, command, revision);
  }

  private async submitLaterLocked(
    course: CourseEntity,
    command: SubmitLaterRevisionCommand,
    revision: CourseRevisionEntity,
  ): Promise<SubmitLaterRevisionOutcome> {
    if (!this.hasCurrentLaterSourceId(course, revision)) return { kind: 'stale_source' };
    if (!this.hasCurrentLaterBaseVersion(course, revision)) return { kind: 'stale_course_version' };
    if (revision.lifecycle !== 'DRAFT') {
      return { kind: 'revision_not_current_draft' };
    }
    revision.lifecycle = 'SUBMITTED';
    revision.submittedById = command.actorId;
    revision.submittedAt = new Date();
    return {
      kind: 'submitted',
      revision: this.toLifecycle(await this.saveRevision(revision), course),
    };
  }

  public async reviewLater(
    command: ReviewLaterRevisionCommand,
  ): Promise<ReviewLaterRevisionOutcome> {
    const course = await this.lockCourse(command.courseId);
    if (course === null) return { kind: 'course_not_found' };
    if (course.ownerId === command.actorId) return { kind: 'self_review_forbidden' };
    const revision = await this.lockLaterRevision(course, command.revisionId);
    if (revision === null) return { kind: 'revision_not_found' };
    return this.reviewLaterLocked(course, command, revision);
  }

  private async reviewLaterLocked(
    course: CourseEntity,
    command: ReviewLaterRevisionCommand,
    revision: CourseRevisionEntity,
  ): Promise<ReviewLaterRevisionOutcome> {
    if (!this.hasCurrentLaterSourceId(course, revision)) return { kind: 'stale_source' };
    if (!this.hasCurrentLaterBaseVersion(course, revision)) return { kind: 'stale_course_version' };
    if (revision.lifecycle !== 'SUBMITTED') {
      return { kind: 'revision_not_current_submitted' };
    }
    revision.reviewedById = command.actorId;
    revision.reviewedAt = new Date();
    revision.reviewReason = command.reason;
    revision.reviewedSourceRevisionId = revision.sourceRevisionId;
    revision.reviewedCourseVersion = course.courseVersion;
    revision.resolvedClassification =
      command.decision === 'ACCEPT' ? command.resolvedClassification : null;
    revision.lifecycle = command.decision === 'ACCEPT' ? 'ACCEPTED' : 'RETURNED';
    if (command.decision === 'ACCEPT')
      revision.kind = command.resolvedClassification ?? 'SUBSTANTIAL';
    return {
      kind: 'reviewed',
      revision: this.toLifecycle(await this.saveRevision(revision), course),
    };
  }

  public async publishLater(
    command: PublishLaterRevisionCommand,
  ): Promise<PublishLaterRevisionOutcome> {
    const course = await this.lockCourse(command.courseId);
    if (course === null) return { kind: 'course_not_found' };
    if (course.ownerId === command.actorId) return { kind: 'self_review_forbidden' };
    const revision = await this.lockLaterRevision(course, command.revisionId);
    if (revision === null) return { kind: 'revision_not_found' };
    return this.publishLaterLocked(course, command, revision);
  }

  private async publishLaterLocked(
    course: CourseEntity,
    command: PublishLaterRevisionCommand,
    revision: CourseRevisionEntity,
  ): Promise<PublishLaterRevisionOutcome> {
    if (course.ownerId === command.actorId) return { kind: 'self_review_forbidden' };
    if (!this.hasCurrentLaterSourceId(course, revision)) return { kind: 'stale_source' };
    if (!this.hasCurrentLaterBaseVersion(course, revision)) return { kind: 'stale_course_version' };
    if (
      revision.lifecycle !== 'ACCEPTED' ||
      revision.reviewedSourceRevisionId !== revision.sourceRevisionId ||
      revision.reviewedCourseVersion !== course.courseVersion
    )
      return { kind: 'revision_not_current_accepted' };
    if (command.expectedCourseVersion !== course.courseVersion)
      return { kind: 'stale_course_version' };
    return {
      kind: 'published',
      publication: await this.selectPublication(
        course,
        revision,
        command.actorId,
        'LATER_PUBLICATION',
      ),
    };
  }

  public async rollbackMinor(
    command: RollbackMinorCorrectionCommand,
  ): Promise<RollbackMinorCorrectionOutcome> {
    const course = await this.lockCourse(command.courseId);
    if (course === null) return { kind: 'course_not_found' };
    if (course.ownerId === command.actorId) return { kind: 'self_review_forbidden' };
    if (command.expectedCourseVersion !== course.courseVersion)
      return { kind: 'stale_course_version' };
    const current = await this.lockLaterRevision(course, command.revisionId);
    if (current === null) return { kind: 'revision_not_found' };
    if (course.currentPublishedRevisionId !== current.id || current.kind !== 'MINOR')
      return { kind: 'rollback_source_mismatch' };
    const sourceId = current.sourceRevisionId;
    if (sourceId === null) return { kind: 'rollback_source_mismatch' };
    const source = await this.entityManager.getRepository(CourseRevisionEntity).findOne({
      where: { id: sourceId, courseId: course.id, lifecycle: 'ACCEPTED' },
      lock: { mode: 'pessimistic_write' },
    });
    if (source === null) return { kind: 'rollback_source_mismatch' };
    return {
      kind: 'rolled_back',
      publication: await this.selectPublication(
        course,
        source,
        command.actorId,
        'ROLLBACK',
        command.reason,
        current.id,
      ),
    };
  }

  private async createLaterRevision(
    course: CourseEntity,
    source: CourseRevisionEntity,
    revisionNumber: number,
    snapshot: CatalogLaterAuthoredSnapshot,
  ): Promise<Nullable<CourseRevisionEntity>> {
    const revisions = this.entityManager.getRepository(CourseRevisionEntity);
    const options = this.entityManager.connection.options;
    const schema = options.type === 'postgres' ? options.schema : undefined;
    if (typeof schema !== 'string')
      throw new Error('Catalog revisions require a PostgreSQL schema.');
    const suppliedStableLessonIds = snapshot.lessons.flatMap((lesson) =>
      lesson.stableLessonId === undefined ? [] : [lesson.stableLessonId],
    );
    if (new Set(suppliedStableLessonIds).size !== suppliedStableLessonIds.length) return null;
    if (suppliedStableLessonIds.length > 0) {
      const known = await this.entityManager.query(
        `SELECT DISTINCT lesson.stable_lesson_id
           FROM "${schema}".catalog_course_revision_lessons lesson
           JOIN "${schema}".catalog_course_revisions known_revision ON known_revision.id = lesson.course_revision_id
           JOIN "${schema}".catalog_course_revision_membership_seals seal ON seal.course_revision_id = known_revision.id
          WHERE known_revision.course_id = $1
            AND lesson.stable_lesson_id = ANY($2::uuid[])`,
        [course.id, suppliedStableLessonIds],
      );
      if (known.length !== suppliedStableLessonIds.length) return null;
    }
    const revision = await revisions.save(
      revisions.create({
        courseId: course.id,
        revisionNumber,
        initialGeneration: null,
        kind: 'PENDING_LATER',
        lifecycle: 'DRAFT',
        sourceRevisionId: source.id,
        baseCourseVersion: course.courseVersion,
        minorLineageRootRevisionId:
          source.kind === 'MINOR' ? (source.minorLineageRootRevisionId ?? source.id) : source.id,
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
          stableLessonId: lesson.stableLessonId ?? randomUUID(),
          title: lesson.title,
          order: lesson.order,
          contentProvenanceId: lesson.contentProvenanceId,
        }),
      ),
    );
    await this.entityManager.query(
      `INSERT INTO "${schema}".catalog_course_revision_membership_seals (course_revision_id) VALUES ($1)`,
      [revision.id],
    );
    return revision;
  }

  private async selectPublication(
    course: CourseEntity,
    revision: CourseRevisionEntity,
    actorId: string,
    selectionKind: PublicationTransitionKind,
    rollbackReason: Nullable<string> = null,
    rollbackSourceRevisionId: Nullable<string> = null,
  ): Promise<CoursePublication> {
    await this.assertCurrentSelectionAndVisibility(course);
    const previousPublishedRevisionId = course.currentPublishedRevisionId;
    course.currentPublishedRevisionId = revision.id;
    course.courseVersion += 1;
    const persistedCourse = await this.entityManager.getRepository(CourseEntity).save(course);
    const histories = this.entityManager.getRepository(CoursePublicationHistoryEntity);
    const history = await histories.save(
      histories.create({
        courseId: course.id,
        publishedRevisionId: revision.id,
        previousPublishedRevisionId,
        publishedById: actorId,
        courseVersion: persistedCourse.courseVersion,
        transitionKind: selectionKind,
        transitionReason: rollbackReason,
        rollbackSourceRevisionId,
      }),
    );
    await this.carryVisibility(course, persistedCourse.courseVersion);
    return CoursePublicationHistoryPersistenceMapper.toDomain(history);
  }

  /** Validates the old pointer before a new selection can become the latest history row. */
  private async assertCurrentSelectionAndVisibility(course: CourseEntity): Promise<void> {
    if (course.currentPublishedRevisionId === null)
      throw new Error('Catalog current selection is unavailable.');
    const histories = this.entityManager.getRepository(CoursePublicationHistoryEntity);
    const latest = await histories.findOne({
      where: { courseId: course.id },
      order: { courseVersion: 'DESC' },
      lock: { mode: 'pessimistic_read' },
    });
    if (latest === null || latest.publishedRevisionId !== course.currentPublishedRevisionId)
      throw new Error('Catalog current selection is unconfirmed.');
    if (latest.courseVersion > course.courseVersion)
      throw new Error('Catalog current selection is future-dated.');
    const state = await this.entityManager
      .getRepository(CoursePublicVisibilityStateEntity)
      .findOne({
        where: { courseId: course.id },
        lock: { mode: 'pessimistic_write' },
      });
    if (state === null || state.courseVersion !== course.courseVersion)
      throw new Error('Unconfirmed Catalog visibility provenance.');
    await this.assertTrustedVisibilityState(course, state);
  }

  private async carryVisibility(course: CourseEntity, courseVersion: number): Promise<void> {
    const state = await this.entityManager
      .getRepository(CoursePublicVisibilityStateEntity)
      .findOne({
        where: { courseId: course.id },
        lock: { mode: 'pessimistic_write' },
      });
    if (state === null || state.courseVersion !== courseVersion - 1)
      throw new Error('Unconfirmed Catalog visibility provenance.');
    state.courseVersion = courseVersion;
    await this.entityManager.getRepository(CoursePublicVisibilityStateEntity).save(state);
  }

  /** Replays the independent P4 provenance before carrying it through a pointer transition. */
  private async assertTrustedVisibilityState(
    course: CourseEntity,
    state: CoursePublicVisibilityStateEntity,
  ): Promise<void> {
    const histories = this.entityManager.getRepository(CoursePublicationHistoryEntity);
    if (state.sourceKind === 'INITIAL_MARKER') {
      if (
        state.currentEventId !== null ||
        state.markerHistoryId === null ||
        state.listingState !== 'LISTED' ||
        state.listingReason !== 'NONE' ||
        state.restrictionScope !== 'NONE' ||
        state.restrictionReason !== 'NONE'
      ) {
        throw new Error('Unconfirmed Catalog visibility provenance.');
      }
      const marker = await histories.findOne({
        where: { id: state.markerHistoryId, courseId: course.id },
        lock: { mode: 'pessimistic_read' },
      });
      const listing = await this.entityManager
        .getRepository(CoursePublicListingEntity)
        .findOne({ where: { courseId: course.id }, lock: { mode: 'pessimistic_read' } });
      const eventCount = await this.entityManager
        .getRepository(CoursePublicVisibilityEventEntity)
        .count({ where: { courseId: course.id } });
      if (
        marker === null ||
        listing?.publicationHistoryId !== marker.id ||
        eventCount !== 0 ||
        marker.transitionKind !== 'FIRST_PUBLICATION' ||
        marker.previousPublishedRevisionId !== null ||
        marker.courseVersion > state.courseVersion
      ) {
        throw new Error('Unconfirmed Catalog visibility provenance.');
      }
      return;
    }
    if (
      state.sourceKind !== 'MODERATION_EVENT' ||
      state.currentEventId === null ||
      state.markerHistoryId !== null
    )
      throw new Error('Unconfirmed Catalog visibility provenance.');
    const events = this.entityManager.getRepository(CoursePublicVisibilityEventEntity);
    const event = await events.findOne({
      where: { id: state.currentEventId, courseId: course.id },
      lock: { mode: 'pessimistic_read' },
    });
    const latest = await events.findOne({
      where: { courseId: course.id },
      order: { resultingCourseVersion: 'DESC' },
      lock: { mode: 'pessimistic_read' },
    });
    if (
      event === null ||
      latest?.id !== event.id ||
      event.resultingCourseVersion > state.courseVersion ||
      event.expectedCourseVersion !== event.resultingCourseVersion - 1 ||
      event.afterListingState !== state.listingState ||
      event.afterListingReason !== state.listingReason ||
      event.afterRestrictionScope !== state.restrictionScope ||
      event.afterRestrictionReason !== state.restrictionReason
    ) {
      throw new Error('Unconfirmed Catalog visibility provenance.');
    }
    const affected = await this.entityManager
      .getRepository(CoursePublicVisibilityEventAffectedLessonEntity)
      .find({ where: { eventId: event.id }, lock: { mode: 'pessimistic_read' } });
    if (affected.length !== event.affectedLessonCount) {
      throw new Error('Unconfirmed Catalog visibility provenance.');
    }
    if (affected.length === 0) return;
    const options = this.entityManager.connection.options;
    const schema = options.type === 'postgres' ? options.schema : undefined;
    if (typeof schema !== 'string')
      throw new Error('Catalog revisions require a PostgreSQL schema.');
    const known = await this.entityManager.query(
      `SELECT DISTINCT lesson.stable_lesson_id
         FROM "${schema}".catalog_course_revision_lessons lesson
         JOIN "${schema}".catalog_course_revisions revision ON revision.id = lesson.course_revision_id
         JOIN "${schema}".catalog_course_revision_membership_seals seal ON seal.course_revision_id = revision.id
        WHERE revision.course_id = $1
          AND lesson.stable_lesson_id = ANY($2::uuid[])`,
      [course.id, affected.map((row) => row.stableLessonId)],
    );
    if (known.length !== affected.length)
      throw new Error('Unconfirmed Catalog visibility provenance.');
  }

  private async lockLaterRevision(
    course: CourseEntity,
    revisionId: string,
  ): Promise<Nullable<CourseRevisionEntity>> {
    return this.entityManager.getRepository(CourseRevisionEntity).findOne({
      where: { id: revisionId.toLowerCase(), courseId: course.id },
      lock: { mode: 'pessimistic_write' },
    });
  }

  private hasCurrentLaterSourceId(course: CourseEntity, revision: CourseRevisionEntity): boolean {
    return (
      revision.kind !== 'INITIAL' && revision.sourceRevisionId === course.currentPublishedRevisionId
    );
  }

  private hasCurrentLaterBaseVersion(
    course: CourseEntity,
    revision: CourseRevisionEntity,
  ): boolean {
    return revision.baseCourseVersion === course.courseVersion;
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

type PublicationTransitionKind = 'LATER_PUBLICATION' | 'ROLLBACK';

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
    if (!(await this.hasTrustedState(course, state)))
      return { kind: 'visibility_state_unconfirmed' };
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

  /** P4 advances only from the same replayable provenance accepted by L4/R2 and public reads. */
  private async hasTrustedState(
    course: CourseEntity,
    state: CoursePublicVisibilityStateEntity,
  ): Promise<boolean> {
    if (state.courseVersion !== course.courseVersion) return false;
    if (state.sourceKind === 'INITIAL_MARKER') {
      if (
        state.currentEventId !== null ||
        state.markerHistoryId === null ||
        state.listingState !== 'LISTED' ||
        state.listingReason !== 'NONE' ||
        state.restrictionScope !== 'NONE' ||
        state.restrictionReason !== 'NONE'
      ) {
        return false;
      }
      const [marker, listing, eventCount] = await Promise.all([
        this.entityManager.getRepository(CoursePublicationHistoryEntity).findOne({
          where: { id: state.markerHistoryId, courseId: course.id },
          lock: { mode: 'pessimistic_read' },
        }),
        this.entityManager.getRepository(CoursePublicListingEntity).findOne({
          where: { courseId: course.id },
          lock: { mode: 'pessimistic_read' },
        }),
        this.entityManager.getRepository(CoursePublicVisibilityEventEntity).count({
          where: { courseId: course.id },
        }),
      ]);
      return (
        marker !== null &&
        listing?.publicationHistoryId === marker.id &&
        eventCount === 0 &&
        marker.transitionKind === 'FIRST_PUBLICATION' &&
        marker.previousPublishedRevisionId === null &&
        marker.courseVersion <= state.courseVersion
      );
    }
    if (
      state.sourceKind !== 'MODERATION_EVENT' ||
      state.currentEventId === null ||
      state.markerHistoryId !== null
    )
      return false;
    const events = this.entityManager.getRepository(CoursePublicVisibilityEventEntity);
    const [event, latest] = await Promise.all([
      events.findOne({
        where: { id: state.currentEventId, courseId: course.id },
        lock: { mode: 'pessimistic_read' },
      }),
      events.findOne({
        where: { courseId: course.id },
        order: { resultingCourseVersion: 'DESC' },
        lock: { mode: 'pessimistic_read' },
      }),
    ]);
    if (
      event === null ||
      latest?.id !== event.id ||
      event.resultingCourseVersion > state.courseVersion ||
      event.expectedCourseVersion !== event.resultingCourseVersion - 1 ||
      event.afterListingState !== state.listingState ||
      event.afterListingReason !== state.listingReason ||
      event.afterRestrictionScope !== state.restrictionScope ||
      event.afterRestrictionReason !== state.restrictionReason
    ) {
      return false;
    }
    const affected = await this.affected(state);
    if (affected.length !== event.affectedLessonCount) return false;
    if (affected.length === 0) return true;
    const options = this.entityManager.connection.options;
    const schema = options.type === 'postgres' ? options.schema : undefined;
    if (typeof schema !== 'string') return false;
    const known = await this.entityManager.query(
      `SELECT DISTINCT lesson.stable_lesson_id
         FROM "${schema}".catalog_course_revision_lessons lesson
         JOIN "${schema}".catalog_course_revisions revision ON revision.id = lesson.course_revision_id
         JOIN "${schema}".catalog_course_revision_membership_seals seal ON seal.course_revision_id = revision.id
        WHERE revision.course_id = $1
          AND lesson.stable_lesson_id = ANY($2::uuid[])`,
      [course.id, affected],
    );
    return known.length === affected.length;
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
