import { EntityManager } from 'typeorm';

import { CourseEntity } from '../entities/course.entity';
import { CoursePublicationHistoryEntity } from '../entities/course-publication-history.entity';
import { CoursePublicListingEntity } from '../entities/course-public-listing.entity';
import { CoursePublicVisibilityEventAffectedLessonEntity } from '../entities/course-public-visibility-event-affected-lesson.entity';
import { CoursePublicVisibilityEventEntity } from '../entities/course-public-visibility-event.entity';
import { CoursePublicVisibilityStateEntity } from '../entities/course-public-visibility-state.entity';
import type { Nullable, Optional } from '#shared/types/absence.types';
import type {
  CatalogLearningCourse,
  CatalogLearningInitialPublicationMarker,
  CatalogLearningProjection,
  CatalogLearningVisibilityState,
} from '../read-models/catalog-learning-projection.read-model';

/** Replays persisted visibility provenance before a Catalog consumer trusts restriction state. */
export async function hasTrustedVisibilityEvidence(
  entityManager: EntityManager,
  course: CourseEntity,
  state: CoursePublicVisibilityStateEntity,
  lockAffectedLessons: boolean,
): Promise<boolean> {
  return (
    (await readTrustedVisibilityEvidence(entityManager, course, state, lockAffectedLessons)) !==
    null
  );
}

export interface TrustedVisibilityEvidence {
  readonly affectedLessons: readonly CoursePublicVisibilityEventAffectedLessonEntity[];
}

interface InitialListingEvidence {
  readonly publicationHistoryId: string;
  readonly noVisibilityEvents: boolean;
}

/**
 * Returns the immutable affected-set evidence only after it agrees with the
 * current visibility state. Callers reuse it instead of re-reading the set.
 */
export async function readTrustedVisibilityEvidence(
  entityManager: EntityManager,
  course: CatalogLearningCourse,
  state: CatalogLearningVisibilityState,
  lockAffectedLessons: boolean,
  projection: CatalogLearningProjection = 'FULL',
): Promise<Nullable<TrustedVisibilityEvidence>> {
  if (state.sourceKind === 'INITIAL_MARKER') {
    if (
      state.currentEventId !== null ||
      state.markerHistoryId === null ||
      state.listingState !== 'LISTED' ||
      state.listingReason !== 'NONE' ||
      state.restrictionScope !== 'NONE' ||
      state.restrictionReason !== 'NONE'
    )
      return null;
    const marker = await lockInitialPublicationMarker(
      entityManager,
      state.markerHistoryId,
      course.id,
      projection,
    );
    const listing = await readInitialListingEvidence(entityManager, course.id);
    return marker !== null &&
      listing?.publicationHistoryId === marker.id &&
      listing.noVisibilityEvents === true &&
      marker.transitionKind === 'FIRST_PUBLICATION' &&
      marker.previousPublishedRevisionId === null &&
      marker.courseVersion <= state.courseVersion
      ? { affectedLessons: [] }
      : null;
  }
  if (
    state.sourceKind !== 'MODERATION_EVENT' ||
    state.currentEventId === null ||
    state.markerHistoryId !== null
  )
    return null;
  const events = entityManager.getRepository(CoursePublicVisibilityEventEntity);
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
  )
    return null;
  const affected = await findAffectedLessons(entityManager, event.id, lockAffectedLessons);
  if (affected.length !== event.affectedLessonCount) return null;
  if (affected.length === 0) return { affectedLessons: [] };
  const options = entityManager.connection.options;
  const schema = options.type === 'postgres' ? options.schema : undefined;
  if (typeof schema !== 'string') return null;
  const known = await entityManager.query(
    `SELECT DISTINCT lesson.stable_lesson_id
       FROM "${schema}".catalog_course_revision_lessons lesson
       JOIN "${schema}".catalog_course_revisions revision ON revision.id = lesson.course_revision_id
       JOIN "${schema}".catalog_course_revision_membership_seals seal ON seal.course_revision_id = revision.id
      WHERE revision.course_id = $1 AND lesson.stable_lesson_id = ANY($2::uuid[])`,
    [course.id, affected.map((row) => row.stableLessonId)],
  );
  return known.length === affected.length ? { affectedLessons: affected } : null;
}

async function lockInitialPublicationMarker(
  entityManager: EntityManager,
  id: string,
  courseId: string,
  projection: CatalogLearningProjection,
): Promise<Nullable<CatalogLearningInitialPublicationMarker>> {
  const marker = entityManager
    .getRepository(CoursePublicationHistoryEntity)
    .createQueryBuilder('CoursePublicationHistoryEntity')
    .setFindOptions({
      where: { id, courseId },
      lock: { mode: 'pessimistic_read' },
      take: 1,
    });
  if (projection === 'FULL') return marker.getOne();
  // My Learning already holds the Course and visibility locks on this manager.
  const row = await marker
    .select('CoursePublicationHistoryEntity.id', 'id')
    .addSelect('CoursePublicationHistoryEntity.transitionKind', 'transitionKind')
    .addSelect(
      'CoursePublicationHistoryEntity.previousPublishedRevisionId',
      'previousPublishedRevisionId',
    )
    .addSelect('CoursePublicationHistoryEntity.courseVersion', 'courseVersion')
    .getRawOne<CatalogLearningInitialPublicationMarker>();
  return row ?? null;
}

async function readInitialListingEvidence(
  entityManager: EntityManager,
  courseId: string,
): Promise<Optional<InitialListingEvidence>> {
  const listing = entityManager
    .getRepository(CoursePublicListingEntity)
    .createQueryBuilder('listing');
  const events = listing
    .subQuery()
    .select('1')
    .from(CoursePublicVisibilityEventEntity, 'event')
    .where('event.courseId = :courseId')
    .getQuery();
  // Callers already hold the Course and visibility locks. Keep the event check in
  // the projection so the immutable listing is still locked on inconsistent evidence.
  return listing
    .select('listing.publicationHistoryId', 'publicationHistoryId')
    .addSelect(`NOT EXISTS ${events}`, 'noVisibilityEvents')
    .where('listing.courseId = :courseId', { courseId })
    .setLock('pessimistic_read', undefined, ['listing'])
    .getRawOne<InitialListingEvidence>();
}

export async function findAffectedLessons(
  entityManager: EntityManager,
  eventId: string,
  lock: boolean,
): Promise<readonly CoursePublicVisibilityEventAffectedLessonEntity[]> {
  const affected = entityManager.getRepository(CoursePublicVisibilityEventAffectedLessonEntity);
  return lock
    ? affected.find({ where: { eventId }, lock: { mode: 'pessimistic_read' } })
    : affected.find({ where: { eventId } });
}
