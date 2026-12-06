import {
  CatalogCommerceSnapshot,
  CatalogCommerceSnapshotFailureReason,
  CatalogSnapshotsFailure,
} from '../../../application/contracts/catalog-commerce-snapshot.contracts';
import {
  CatalogCommercePublicationHistoryRawFact,
  CatalogCommerceCoursePresentReadModel,
  CatalogCommerceSnapshotReadModel,
  CatalogCommerceVisibilityEventRawFact,
  CatalogCommerceVisibilityStateRawFact,
} from '../read-models/catalog-commerce-snapshot-read-model';
import { isUuid } from '#shared/validation/uuid.validation';

export interface MapCatalogCommerceSnapshotReadModelInput {
  readonly readModel: CatalogCommerceSnapshotReadModel;
}

export type CatalogCommerceSnapshotMapping = CatalogCommerceSnapshot | CatalogSnapshotsFailure;

interface ValidVisibilityEvent extends CatalogCommerceVisibilityEventRawFact {
  readonly affectedLessonCount: number;
  readonly courseId: string;
  readonly eventId: string;
  readonly expectedCourseVersion: number;
  readonly resultingCourseVersion: number;
}

/**
 * Converts raw, already locked Catalog persistence facts into the narrow
 * Commerce snapshot result. This mapper is the sole normal-failure classifier.
 */
export class CatalogCommerceSnapshotReadModelMapper {
  public static map(
    input: MapCatalogCommerceSnapshotReadModelInput,
  ): CatalogCommerceSnapshotMapping {
    if (input.readModel.kind === 'COURSE_ABSENT')
      return failure('COURSE_NOT_FOUND', input.readModel.requestedCourseId);

    const model = input.readModel;
    const courseId = model.requestedCourseId;
    if (!isUuid(courseId) || !hasIndependentFacts(model)) return corruption(courseId);

    const pointer = model.rawCurrentPointer.selectedRevisionId;
    if (pointer === null) return mapNullPointer(model);
    if (!isUuid(pointer)) return corruption(courseId);

    const price = model.rawSelectedPrice;
    if (
      !hasValidSelection(model, pointer) ||
      price === null ||
      !isNonNegativeInteger(price.amount) ||
      typeof price.currency !== 'string' ||
      !/^[A-Z]{3}$/.test(price.currency)
    )
      return corruption(courseId);

    const visibility = mapVisibility(model);
    if (visibility === 'CORRUPT') return corruption(courseId);
    if (visibility === 'NOT_PURCHASABLE') return failure('COURSE_NOT_PURCHASABLE', courseId);
    if (visibility === 'RESTRICTED') return failure('COURSE_RESTRICTED', courseId);

    return {
      courseId,
      courseRevisionId: pointer,
      priceMinorUnits: price.amount,
      currencyCode: price.currency,
    };
  }
}

function mapNullPointer(
  model: CatalogCommerceCoursePresentReadModel,
): CatalogCommerceSnapshotMapping {
  const courseId = model.requestedCourseId;
  if (
    model.rawSelectedRevision !== null ||
    model.rawSelectedRevisionSeal !== null ||
    model.rawSelectedPrice !== null
  )
    return corruption(courseId);

  const visibility = mapVisibility(model);
  if (visibility === 'CORRUPT') return corruption(courseId);

  const history = model.rawLatestPublicationHistory;
  const courseVersion = model.rawCourse.version;
  if (
    history !== null &&
    (!hasValidHistory(history) ||
      history.courseId !== courseId ||
      !isPositiveInteger(history.courseVersion) ||
      !isNonNegativeInteger(courseVersion) ||
      history.courseVersion > courseVersion)
  )
    return corruption(courseId);

  return failure('COURSE_NOT_PURCHASABLE', courseId);
}

function hasIndependentFacts(model: CatalogCommerceCoursePresentReadModel): boolean {
  const courseId = model.requestedCourseId;
  const known = model.rawKnownStableLessonIds;
  const courseVersion = model.rawCourse.version;
  const stableLessonIds = known.stableLessonIds;
  if (
    model.rawCourse.courseId !== courseId ||
    known.courseId !== courseId ||
    !isUuid(model.rawCourse.courseId) ||
    !isUuid(known.courseId) ||
    !isNonNegativeInteger(courseVersion) ||
    !hasUniqueUuids(stableLessonIds)
  )
    return false;

  return model.rawVisibilityAffectedLessons.every(
    (row) => isUuid(row.eventId) && isUuid(row.stableLessonId),
  );
}

function hasValidSelection(model: CatalogCommerceCoursePresentReadModel, pointer: string): boolean {
  const revision = model.rawSelectedRevision;
  const seal = model.rawSelectedRevisionSeal;
  const history = model.rawLatestPublicationHistory;
  if (revision === null || seal === null || history === null) return false;

  return (
    isUuid(revision.revisionId) &&
    isUuid(revision.courseId) &&
    isUuid(seal.courseRevisionId) &&
    hasValidHistory(history) &&
    revision.revisionId === pointer &&
    revision.courseId === model.requestedCourseId &&
    seal.courseRevisionId === pointer &&
    history.courseId === model.requestedCourseId &&
    history.publishedRevisionId === pointer &&
    isPositiveInteger(history.courseVersion) &&
    isNonNegativeInteger(model.rawCourse.version) &&
    history.courseVersion <= model.rawCourse.version &&
    revision.lifecycleState === 'ACCEPTED' &&
    isPublishedKind(revision.kind) &&
    (history.transitionKind !== 'FIRST_PUBLICATION' || revision.kind === 'INITIAL')
  );
}

function mapVisibility(
  model: CatalogCommerceCoursePresentReadModel,
): 'AVAILABLE' | 'NOT_PURCHASABLE' | 'RESTRICTED' | 'CORRUPT' {
  const state = model.rawVisibilityState;
  const listing = model.rawPublicListing;
  const marker = model.rawVisibilityMarkerHistory;
  const currentEvent = model.rawVisibilityCurrentEvent;
  const latestEvent = model.rawVisibilityLatestEvent;
  const affected = model.rawVisibilityAffectedLessons;
  const courseId = model.requestedCourseId;

  if (state === null) {
    if (
      listing !== null ||
      marker !== null ||
      currentEvent !== null ||
      latestEvent !== null ||
      affected.length > 0
    )
      return 'CORRUPT';
    const history = model.rawLatestPublicationHistory;
    return history !== null && history.transitionKind !== 'FIRST_PUBLICATION'
      ? 'CORRUPT'
      : 'NOT_PURCHASABLE';
  }

  if (
    state.courseId !== courseId ||
    state.courseVersion !== model.rawCourse.version ||
    !isUuid(state.courseId) ||
    !isNonNegativeInteger(state.courseVersion) ||
    !hasAllowedStatePairs(state)
  )
    return 'CORRUPT';
  if (
    listing !== null &&
    (!isUuid(listing.courseId) ||
      !isUuid(listing.publicationHistoryId) ||
      listing.courseId !== courseId)
  )
    return 'CORRUPT';

  if (state.sourceKind === 'INITIAL_MARKER') {
    if (
      state.currentEventId !== null ||
      !isUuid(state.markerHistoryId) ||
      listing === null ||
      marker === null ||
      !hasValidHistory(marker) ||
      currentEvent !== null ||
      latestEvent !== null ||
      affected.length !== 0 ||
      state.listingState !== 'LISTED' ||
      state.listingReason !== 'NONE' ||
      state.restrictionScope !== 'NONE' ||
      state.restrictionReason !== 'NONE' ||
      listing.courseId !== courseId ||
      listing.publicationHistoryId !== state.markerHistoryId ||
      marker.historyId !== state.markerHistoryId ||
      marker.courseId !== courseId ||
      marker.transitionKind !== 'FIRST_PUBLICATION' ||
      marker.previousPublishedRevisionId !== null ||
      !isPositiveInteger(marker.courseVersion) ||
      !isNonNegativeInteger(state.courseVersion) ||
      marker.courseVersion > state.courseVersion
    )
      return 'CORRUPT';
  } else if (state.sourceKind === 'MODERATION_EVENT') {
    if (
      state.markerHistoryId !== null ||
      marker !== null ||
      !isUuid(state.currentEventId) ||
      currentEvent === null ||
      latestEvent === null ||
      currentEvent.eventId !== state.currentEventId ||
      latestEvent.eventId !== state.currentEventId ||
      !hasValidEvent(currentEvent, courseId) ||
      !hasValidEvent(latestEvent, courseId) ||
      !sameEventFacts(currentEvent, latestEvent) ||
      currentEvent.expectedCourseVersion !== currentEvent.resultingCourseVersion - 1 ||
      currentEvent.resultingCourseVersion > state.courseVersion ||
      currentEvent.afterListingState !== state.listingState ||
      currentEvent.afterListingReason !== state.listingReason ||
      currentEvent.afterRestrictionScope !== state.restrictionScope ||
      currentEvent.afterRestrictionReason !== state.restrictionReason
    )
      return 'CORRUPT';
  } else {
    return 'CORRUPT';
  }

  if (!hasValidAffectedFacts(model)) return 'CORRUPT';
  if (state.listingState === 'UNLISTED') return 'NOT_PURCHASABLE';
  return state.restrictionScope === 'WHOLE_COURSE' ? 'RESTRICTED' : 'AVAILABLE';
}

function hasValidAffectedFacts(model: CatalogCommerceCoursePresentReadModel): boolean {
  const state = model.rawVisibilityState;
  if (state === null) return false;
  const affected = model.rawVisibilityAffectedLessons;
  const stableLessonIds = model.rawKnownStableLessonIds.stableLessonIds;
  if (!hasUniqueUuids(stableLessonIds)) return false;
  const knownIds = new Set(stableLessonIds);
  if (state.restrictionScope === 'AFFECTED_LESSONS') {
    return (
      affected.length > 0 &&
      new Set(affected.map((row) => row.stableLessonId)).size === affected.length &&
      affected.every(
        (row) =>
          isUuid(row.eventId) &&
          isUuid(row.stableLessonId) &&
          row.eventId === state.currentEventId &&
          knownIds.has(row.stableLessonId),
      ) &&
      model.rawVisibilityCurrentEvent !== null &&
      model.rawVisibilityCurrentEvent.affectedLessonCount === affected.length
    );
  }
  return affected.length === 0 && (model.rawVisibilityCurrentEvent?.affectedLessonCount ?? 0) === 0;
}

function hasValidHistory(value: CatalogCommercePublicationHistoryRawFact): boolean {
  return (
    isUuid(value.historyId) &&
    isUuid(value.courseId) &&
    isUuid(value.publishedRevisionId) &&
    isPositiveInteger(value.courseVersion) &&
    ((value.transitionKind === 'FIRST_PUBLICATION' && value.previousPublishedRevisionId === null) ||
      ((value.transitionKind === 'LATER_PUBLICATION' || value.transitionKind === 'ROLLBACK') &&
        isUuid(value.previousPublishedRevisionId)))
  );
}

function hasValidEvent(
  value: CatalogCommerceVisibilityEventRawFact,
  courseId: string,
): value is ValidVisibilityEvent {
  return (
    isUuid(value.eventId) &&
    value.courseId === courseId &&
    isUuid(value.courseId) &&
    isNonNegativeInteger(value.expectedCourseVersion) &&
    isNonNegativeInteger(value.resultingCourseVersion) &&
    isNonNegativeInteger(value.affectedLessonCount)
  );
}

function sameEventFacts(
  left: CatalogCommerceVisibilityEventRawFact,
  right: CatalogCommerceVisibilityEventRawFact,
): boolean {
  return (
    left.courseId === right.courseId &&
    left.expectedCourseVersion === right.expectedCourseVersion &&
    left.resultingCourseVersion === right.resultingCourseVersion &&
    left.afterListingState === right.afterListingState &&
    left.afterListingReason === right.afterListingReason &&
    left.afterRestrictionScope === right.afterRestrictionScope &&
    left.afterRestrictionReason === right.afterRestrictionReason &&
    left.affectedLessonCount === right.affectedLessonCount
  );
}

function hasAllowedStatePairs(state: CatalogCommerceVisibilityStateRawFact): boolean {
  return (
    ((state.listingState === 'LISTED' && state.listingReason === 'NONE') ||
      (state.listingState === 'UNLISTED' && state.listingReason === 'OUTDATED')) &&
    ((state.restrictionScope === 'NONE' && state.restrictionReason === 'NONE') ||
      ((state.restrictionScope === 'WHOLE_COURSE' ||
        state.restrictionScope === 'AFFECTED_LESSONS') &&
        (state.restrictionReason === 'SIGNIFICANT_ERROR' ||
          state.restrictionReason === 'DANGEROUS_OR_RIGHTS')))
  );
}

function isPublishedKind(value: unknown): boolean {
  return (
    value === 'INITIAL' || value === 'MINOR' || value === 'ADDITIVE' || value === 'SUBSTANTIAL'
  );
}

function hasUniqueUuids(values: unknown): values is readonly string[] {
  return Array.isArray(values) && values.every(isUuid) && new Set(values).size === values.length;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return isNonNegativeInteger(value) && value > 0;
}

function failure(
  reason: CatalogCommerceSnapshotFailureReason,
  courseId: string,
): CatalogSnapshotsFailure {
  return { kind: 'FAILURE', reason, courseId };
}

function corruption(courseId: string): CatalogSnapshotsFailure {
  return failure('CATALOG_SNAPSHOT_CORRUPT', courseId);
}
