import { EntityManager } from 'typeorm';

import {
  CatalogCommerceSnapshotUnavailableError,
  CatalogSnapshotsFailure,
  CatalogSnapshotsSuccess,
  LockCatalogCommerceSnapshotsInput,
} from '../../../application/contracts/catalog-commerce-snapshot.contracts';
import { CatalogCommerceSnapshotPort } from '../../../application/interfaces/catalog-commerce-snapshot.port';
import { CatalogCommerceSnapshotReadModelMapper } from '../mappers/catalog-commerce-snapshot-read-model.mapper';
import {
  CatalogCommerceAffectedLessonRawFact,
  CatalogCommerceCurrentPointerRawFact,
  CatalogCommercePriceRawFact,
  CatalogCommercePublicationHistoryRawFact,
  CatalogCommercePublicListingRawFact,
  CatalogCommerceRevisionRawFact,
  CatalogCommerceRevisionSealRawFact,
  CatalogCommerceSnapshotReadModel,
  CatalogCommerceSnapshotReadModelRequest,
  CatalogCommerceVisibilityEventRawFact,
  CatalogCommerceVisibilityStateRawFact,
} from '../read-models/catalog-commerce-snapshot-read-model';
import type { Nullable } from '#shared/types/absence.types';
import { isUuid } from '#shared/validation/uuid.validation';

interface CatalogCommerceLockedCourseRawRow extends CatalogCommerceCurrentPointerRawFact {
  readonly courseId: unknown;
  readonly version: unknown;
}
interface CatalogCommerceRevisionPriceRawRow
  extends CatalogCommerceRevisionRawFact, CatalogCommercePriceRawFact {}
interface CatalogCommerceSelectedFacts {
  readonly revision: Nullable<CatalogCommerceRevisionPriceRawRow>;
  readonly seal: Nullable<CatalogCommerceRevisionSealRawFact>;
}
interface CatalogCommerceVisibilityFacts {
  readonly markerHistory: Nullable<CatalogCommercePublicationHistoryRawFact>;
  readonly currentEvent: Nullable<CatalogCommerceVisibilityEventRawFact>;
  readonly latestEvent: Nullable<CatalogCommerceVisibilityEventRawFact>;
  readonly affectedLessons: readonly CatalogCommerceAffectedLessonRawFact[];
}

const HISTORY_PROJECTION = `history.id AS "historyId", history.course_id AS "courseId",
  history.published_revision_id AS "publishedRevisionId",
  history.previous_published_revision_id AS "previousPublishedRevisionId",
  history.course_version AS "courseVersion", history.transition_kind AS "transitionKind"`;
const EVENT_PROJECTION = `event.id AS "eventId", event.course_id AS "courseId",
  event.expected_course_version AS "expectedCourseVersion",
  event.resulting_course_version AS "resultingCourseVersion",
  event.after_listing_state AS "afterListingState", event.after_listing_reason AS "afterListingReason",
  event.after_restriction_scope AS "afterRestrictionScope",
  event.after_restriction_reason AS "afterRestrictionReason",
  event.affected_lesson_count AS "affectedLessonCount"`;

/** Reads raw Catalog facts under a caller-owned PostgreSQL transaction and Course lock. */
export class TypeOrmCatalogCommerceSnapshotRepository implements CatalogCommerceSnapshotPort {
  public constructor(private readonly entityManager: EntityManager) {}

  public async lockPurchasableSnapshots(
    input: LockCatalogCommerceSnapshotsInput,
  ): Promise<CatalogSnapshotsSuccess | CatalogSnapshotsFailure> {
    try {
      this.assertActiveTransaction();
      const snapshots = [];
      for (const requestedCourseId of this.normalizeInput(input)) {
        const mapped = CatalogCommerceSnapshotReadModelMapper.map({
          readModel: await this.readLockedCatalogCommerceSnapshotReadModel({ requestedCourseId }),
        });
        if ('kind' in mapped) return mapped;
        snapshots.push(mapped);
      }
      return { kind: 'SUCCESS', snapshots };
    } catch (error: unknown) {
      if (error instanceof CatalogCommerceSnapshotUnavailableError) throw error;
      throw new CatalogCommerceSnapshotUnavailableError();
    }
  }

  public async readLockedCatalogCommerceSnapshotReadModel(
    input: CatalogCommerceSnapshotReadModelRequest,
  ): Promise<CatalogCommerceSnapshotReadModel> {
    this.assertActiveTransaction();
    const schema = this.postgresSchema();
    const course = await this.oneRow<CatalogCommerceLockedCourseRawRow>(
      `SELECT course.id AS "courseId", course.course_version AS version,
              course.current_published_revision_id AS "selectedRevisionId"
         FROM "${schema}".catalog_courses course WHERE course.id = $1 FOR UPDATE`,
      [input.requestedCourseId],
    );
    if (course === null)
      return { kind: 'COURSE_ABSENT', requestedCourseId: input.requestedCourseId };

    const latestHistory = await this.oneHistory(schema, input.requestedCourseId);
    const listing = await this.oneRow<CatalogCommercePublicListingRawFact>(
      `SELECT listing.course_id AS "courseId", listing.publication_history_id AS "publicationHistoryId"
         FROM "${schema}".catalog_course_public_listings listing
        WHERE listing.course_id = $1 FOR KEY SHARE`,
      [input.requestedCourseId],
    );
    const state = await this.oneRow<CatalogCommerceVisibilityStateRawFact>(
      `SELECT state.course_id AS "courseId", state.listing_state AS "listingState",
              state.listing_reason AS "listingReason", state.restriction_scope AS "restrictionScope",
              state.restriction_reason AS "restrictionReason", state.course_version AS "courseVersion",
              state.current_event_id AS "currentEventId", state.marker_history_id AS "markerHistoryId",
              state.source_kind AS "sourceKind"
         FROM "${schema}".catalog_course_public_visibility_states state
        WHERE state.course_id = $1 FOR KEY SHARE`,
      [input.requestedCourseId],
    );
    const knownStableLessonIds = await this.knownStableLessonIds(schema, input.requestedCourseId);
    const selected = isUuid(course.selectedRevisionId)
      ? await this.selectedFacts(schema, input.requestedCourseId, course.selectedRevisionId)
      : { revision: null, seal: null };
    const visibility = await this.visibilityFacts(schema, input.requestedCourseId, state);

    return {
      kind: 'COURSE_PRESENT',
      requestedCourseId: input.requestedCourseId,
      rawCourse: { courseId: course.courseId, version: course.version },
      rawCurrentPointer: { selectedRevisionId: course.selectedRevisionId },
      rawSelectedRevision: selected.revision,
      rawSelectedRevisionSeal: selected.seal,
      rawLatestPublicationHistory: latestHistory,
      rawSelectedPrice:
        selected.revision === null
          ? null
          : {
              amount: selected.revision.amount,
              currency: selected.revision.currency,
            },
      rawPublicListing: listing,
      rawVisibilityState: state,
      rawVisibilityMarkerHistory: visibility.markerHistory,
      rawVisibilityCurrentEvent: visibility.currentEvent,
      rawVisibilityLatestEvent: visibility.latestEvent,
      rawVisibilityAffectedLessons: visibility.affectedLessons,
      rawKnownStableLessonIds: {
        courseId: input.requestedCourseId,
        stableLessonIds: knownStableLessonIds,
      },
    };
  }

  private normalizeInput(input: LockCatalogCommerceSnapshotsInput): readonly string[] {
    if (
      typeof input.actorId !== 'string' ||
      !isUuid(input.actorId) ||
      !Array.isArray(input.courseIds)
    )
      throw new CatalogCommerceSnapshotUnavailableError();
    const normalized: string[] = [];
    for (const courseId of input.courseIds) {
      if (!isUuid(courseId)) throw new CatalogCommerceSnapshotUnavailableError();
      normalized.push(courseId.toLowerCase());
    }
    if (new Set(normalized).size !== normalized.length)
      throw new CatalogCommerceSnapshotUnavailableError();
    return normalized.sort();
  }

  private async selectedFacts(
    schema: string,
    courseId: string,
    revisionId: string,
  ): Promise<CatalogCommerceSelectedFacts> {
    const revision = await this.oneRow<CatalogCommerceRevisionPriceRawRow>(
      `SELECT revision.id AS "revisionId", revision.course_id AS "courseId", revision.kind,
              revision.lifecycle AS "lifecycleState", revision.price_amount::double precision AS amount,
              revision.price_currency AS currency
         FROM "${schema}".catalog_course_revisions revision
        WHERE revision.id = $2 AND revision.course_id = $1 FOR KEY SHARE`,
      [courseId, revisionId],
    );
    const seal = await this.oneRow<CatalogCommerceRevisionSealRawFact>(
      `SELECT seal.course_revision_id AS "courseRevisionId"
         FROM "${schema}".catalog_course_revision_membership_seals seal
        WHERE seal.course_revision_id = $1 FOR KEY SHARE`,
      [revisionId],
    );
    return { revision, seal };
  }

  private async visibilityFacts(
    schema: string,
    lockedCourseId: string,
    state: Nullable<CatalogCommerceVisibilityStateRawFact>,
  ): Promise<CatalogCommerceVisibilityFacts> {
    const courseId = state !== null && isUuid(state.courseId) ? state.courseId : lockedCourseId;
    const markerHistory = isUuid(state?.markerHistoryId)
      ? await this.oneHistoryById(schema, courseId, state.markerHistoryId)
      : null;
    const currentEvent = isUuid(state?.currentEventId)
      ? await this.oneEventById(schema, courseId, state.currentEventId)
      : null;
    const latestEvent = await this.oneLatestEvent(schema, courseId);
    const affectedLessons = isUuid(state?.currentEventId)
      ? await this.affectedLessons(schema, state.currentEventId)
      : [];
    return { markerHistory, currentEvent, latestEvent, affectedLessons };
  }

  private async oneHistory(
    schema: string,
    courseId: string,
  ): Promise<Nullable<CatalogCommercePublicationHistoryRawFact>> {
    return this.oneRow<CatalogCommercePublicationHistoryRawFact>(
      `SELECT ${HISTORY_PROJECTION} FROM "${schema}".catalog_course_publication_history history
        WHERE history.course_id = $1 ORDER BY history.course_version DESC LIMIT 1 FOR KEY SHARE`,
      [courseId],
    );
  }
  private async oneHistoryById(
    schema: string,
    courseId: string,
    historyId: string,
  ): Promise<Nullable<CatalogCommercePublicationHistoryRawFact>> {
    return this.oneRow<CatalogCommercePublicationHistoryRawFact>(
      `SELECT ${HISTORY_PROJECTION} FROM "${schema}".catalog_course_publication_history history
        WHERE history.id = $2 AND history.course_id = $1 FOR KEY SHARE`,
      [courseId, historyId],
    );
  }
  private async oneEventById(
    schema: string,
    courseId: string,
    eventId: string,
  ): Promise<Nullable<CatalogCommerceVisibilityEventRawFact>> {
    return this.oneRow<CatalogCommerceVisibilityEventRawFact>(
      `SELECT ${EVENT_PROJECTION} FROM "${schema}".catalog_course_public_visibility_events event
        WHERE event.id = $2 AND event.course_id = $1 FOR KEY SHARE`,
      [courseId, eventId],
    );
  }
  private async oneLatestEvent(
    schema: string,
    courseId: string,
  ): Promise<Nullable<CatalogCommerceVisibilityEventRawFact>> {
    return this.oneRow<CatalogCommerceVisibilityEventRawFact>(
      `SELECT ${EVENT_PROJECTION} FROM "${schema}".catalog_course_public_visibility_events event
        WHERE event.course_id = $1 ORDER BY event.resulting_course_version DESC LIMIT 1 FOR KEY SHARE`,
      [courseId],
    );
  }
  private async affectedLessons(
    schema: string,
    eventId: string,
  ): Promise<readonly CatalogCommerceAffectedLessonRawFact[]> {
    return this.rows<CatalogCommerceAffectedLessonRawFact>(
      `SELECT affected.event_id AS "eventId", affected.stable_lesson_id AS "stableLessonId"
         FROM "${schema}".catalog_course_public_visibility_event_affected_lessons affected
        WHERE affected.event_id = $1 FOR KEY SHARE`,
      [eventId],
    );
  }
  private async knownStableLessonIds(
    schema: string,
    courseId: string,
  ): Promise<readonly unknown[]> {
    const rows = await this.rows<{ readonly stableLessonId: unknown }>(
      `SELECT DISTINCT lesson.stable_lesson_id AS "stableLessonId"
         FROM "${schema}".catalog_course_revision_lessons lesson
         JOIN "${schema}".catalog_course_revisions revision ON revision.id = lesson.course_revision_id
         JOIN "${schema}".catalog_course_revision_membership_seals seal ON seal.course_revision_id = revision.id
        WHERE revision.course_id = $1`,
      [courseId],
    );
    return rows.map((row) => row.stableLessonId);
  }
  private assertActiveTransaction(): void {
    const runner = this.entityManager.queryRunner;
    if (runner === undefined || runner.isReleased || !runner.isTransactionActive)
      throw new CatalogCommerceSnapshotUnavailableError();
  }
  private postgresSchema(): string {
    const options = this.entityManager.connection.options;
    const schema = options.type === 'postgres' ? options.schema : undefined;
    if (typeof schema !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema))
      throw new CatalogCommerceSnapshotUnavailableError();
    return schema;
  }
  private async oneRow<Row extends object>(
    query: string,
    parameters: unknown[],
  ): Promise<Nullable<Row>> {
    const rows = await this.rows<Row>(query, parameters);
    if (rows.length > 1) throw new CatalogCommerceSnapshotUnavailableError();
    return rows[0] ?? null;
  }
  private async rows<Row extends object>(query: string, parameters: unknown[]): Promise<Row[]> {
    const result: unknown = await this.entityManager.query<Row[]>(query, parameters);
    if (!isObjectRows<Row>(result)) throw new CatalogCommerceSnapshotUnavailableError();
    return result;
  }
}

function isObjectRows<Row extends object>(value: unknown): value is Row[] {
  return Array.isArray(value) && value.every((row) => typeof row === 'object' && row !== null);
}
