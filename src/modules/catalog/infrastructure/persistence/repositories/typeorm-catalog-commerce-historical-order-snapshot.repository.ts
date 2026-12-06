import { EntityManager } from 'typeorm';

import {
  CatalogHistoricalOrderSnapshotInvariantError,
  CatalogHistoricalOrderSnapshotUnavailableError,
  CommerceOrderRevisionLockHint,
  LockCatalogCommerceHistoricalOrderSnapshotsInput,
} from '../../../application/contracts/catalog-commerce-snapshot.contracts';
import { CatalogCommerceHistoricalOrderSnapshotRecord } from '../read-models/catalog-commerce-historical-order-snapshot-read-model';
import type { Nullable } from '#shared/types/absence.types';
import { isUuid } from '#shared/validation/uuid.validation';

interface LockedCourseRow {
  readonly lockedCourseId: unknown;
}

interface LockedRevisionRow {
  readonly lockedCourseRevisionId: unknown;
  readonly lifecycleState: unknown;
}

interface HistoricalPublicationRow {
  readonly publicationHistoryCourseId: unknown;
  readonly publicationHistoryRevisionId: unknown;
}

/** Locks historical Catalog revision facts through the caller-owned transaction only. */
export class TypeOrmCatalogCommerceHistoricalOrderSnapshotRepository {
  public constructor(private readonly entityManager: EntityManager) {}

  public async lockImmutableOrderSnapshots(
    input: LockCatalogCommerceHistoricalOrderSnapshotsInput,
  ): Promise<readonly CatalogCommerceHistoricalOrderSnapshotRecord[]> {
    this.assertActiveTransaction();
    const requestedPairs = this.normalizeInput(input);
    const records = [];
    let currentCourseId: Nullable<string> = null;
    let lockedCourse: Nullable<LockedCourseRow> = null;
    for (const requested of requestedPairs) {
      if (requested.courseId !== currentCourseId) {
        currentCourseId = requested.courseId;
        lockedCourse = await this.lockCourse(requested.courseId);
      }
      if (lockedCourse === null) throw new CatalogHistoricalOrderSnapshotUnavailableError();
      records.push(await this.lockOne(requested, lockedCourse));
    }
    return records;
  }

  private normalizeInput(
    input: LockCatalogCommerceHistoricalOrderSnapshotsInput,
  ): readonly CommerceOrderRevisionLockHint[] {
    if (typeof input !== 'object' || input === null || !Array.isArray(input.orderItems))
      throw new CatalogHistoricalOrderSnapshotInvariantError();

    const requestedPairs = new Map<string, CommerceOrderRevisionLockHint>();
    for (const orderItem of input.orderItems) {
      if (!isHistoricalOrderSnapshotHint(orderItem))
        throw new CatalogHistoricalOrderSnapshotInvariantError();
      const normalized = {
        courseId: orderItem.courseId.toLowerCase(),
        courseRevisionId: orderItem.courseRevisionId.toLowerCase(),
      };
      requestedPairs.set(`${normalized.courseId}:${normalized.courseRevisionId}`, normalized);
    }

    return [...requestedPairs.values()].sort(compareHistoricalOrderSnapshotHints);
  }

  private async lockOne(
    requested: CommerceOrderRevisionLockHint,
    course: LockedCourseRow,
  ): Promise<CatalogCommerceHistoricalOrderSnapshotRecord> {
    const schema = this.postgresSchema();
    const revision = await this.oneRow<LockedRevisionRow>(
      `SELECT revision.id AS "lockedCourseRevisionId", revision.lifecycle AS "lifecycleState"
         FROM "${schema}".catalog_course_revisions revision
        WHERE revision.id = $2 AND revision.course_id = $1 FOR UPDATE`,
      [requested.courseId, requested.courseRevisionId],
    );
    if (revision === null) throw new CatalogHistoricalOrderSnapshotInvariantError();

    const history = await this.oneHistoricalPublication(schema, requested);
    if (history === null) throw new CatalogHistoricalOrderSnapshotInvariantError();

    return {
      requestedCourseId: requested.courseId,
      requestedCourseRevisionId: requested.courseRevisionId,
      lockedCourseId: course.lockedCourseId,
      lockedCourseRevisionId: revision.lockedCourseRevisionId,
      lifecycleState: revision.lifecycleState,
      publicationHistoryCourseId: history.publicationHistoryCourseId,
      publicationHistoryRevisionId: history.publicationHistoryRevisionId,
    };
  }

  private async lockCourse(courseId: string): Promise<LockedCourseRow> {
    const schema = this.postgresSchema();
    const course = await this.oneRow<LockedCourseRow>(
      `SELECT course.id AS "lockedCourseId"
         FROM "${schema}".catalog_courses course
        WHERE course.id = $1 FOR UPDATE`,
      [courseId],
    );
    if (course === null) throw new CatalogHistoricalOrderSnapshotInvariantError();
    return course;
  }

  private async oneHistoricalPublication(
    schema: string,
    requested: CommerceOrderRevisionLockHint,
  ): Promise<Nullable<HistoricalPublicationRow>> {
    return this.oneRow<HistoricalPublicationRow>(
      `SELECT history.course_id AS "publicationHistoryCourseId",
              history.published_revision_id AS "publicationHistoryRevisionId"
         FROM "${schema}".catalog_course_publication_history history
        WHERE history.course_id = $1 AND history.published_revision_id = $2
        ORDER BY history.course_version ASC,
                 history.id ASC
        LIMIT 1 FOR SHARE`,
      [requested.courseId, requested.courseRevisionId],
    );
  }

  private assertActiveTransaction(): void {
    const runner = this.entityManager.queryRunner;
    if (runner === undefined || runner.isReleased || !runner.isTransactionActive)
      throw new CatalogHistoricalOrderSnapshotUnavailableError();
  }

  private postgresSchema(): string {
    const options = this.entityManager.connection.options;
    const schema = options.type === 'postgres' ? options.schema : undefined;
    if (typeof schema !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema))
      throw new CatalogHistoricalOrderSnapshotUnavailableError();
    return schema;
  }

  private async oneRow<Row extends object>(
    query: string,
    parameters: unknown[],
  ): Promise<Nullable<Row>> {
    const rows = await this.rows<Row>(query, parameters);
    if (rows.length > 1) throw new CatalogHistoricalOrderSnapshotUnavailableError();
    return rows[0] ?? null;
  }

  private async rows<Row extends object>(query: string, parameters: unknown[]): Promise<Row[]> {
    const result: unknown = await this.entityManager.query<Row[]>(query, parameters);
    if (!isObjectRows<Row>(result)) throw new CatalogHistoricalOrderSnapshotUnavailableError();
    return result;
  }
}

function isHistoricalOrderSnapshotHint(value: unknown): value is CommerceOrderRevisionLockHint {
  return (
    typeof value === 'object' &&
    value !== null &&
    'courseId' in value &&
    'courseRevisionId' in value &&
    isUuid(value.courseId) &&
    isUuid(value.courseRevisionId)
  );
}

function compareHistoricalOrderSnapshotHints(
  left: CommerceOrderRevisionLockHint,
  right: CommerceOrderRevisionLockHint,
): number {
  if (left.courseId < right.courseId) return -1;
  if (left.courseId > right.courseId) return 1;
  if (left.courseRevisionId < right.courseRevisionId) return -1;
  if (left.courseRevisionId > right.courseRevisionId) return 1;
  return 0;
}

function isObjectRows<Row extends object>(value: unknown): value is Row[] {
  return Array.isArray(value) && value.every((row) => typeof row === 'object' && row !== null);
}
