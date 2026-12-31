import { DataSource, EntityManager, type SelectQueryBuilder } from 'typeorm';

import {
  EffectiveMinorRevision,
  EffectiveMinorRevisionQuery,
} from '../../../application/contracts/catalog-effective-minor.contracts';
import type { CatalogLearningAcquiredRevisionKey } from '../../../application/contracts/catalog-learning-snapshot.contracts';
import { EffectiveMinorRevisionPort } from '../../../application/interfaces/catalog-effective-minor.port';
import type { CatalogRevisionKind } from '../../../domain/catalog.types';
import { CourseRevisionEntity } from '../entities/course-revision.entity';
import type { CourseEntity } from '../entities/course.entity';
import type {
  CatalogLearningAcquiredRevision,
  CatalogLearningProjection,
} from '../read-models/catalog-learning-projection.read-model';
import type { Nullable, Optional } from '#shared/types/absence.types';

const CURRENT_SELECTION_KINDS: readonly CatalogRevisionKind[] = [
  'INITIAL',
  'MINOR',
  'ADDITIVE',
  'SUBSTANTIAL',
];

export interface LatestCatalogPublication {
  readonly revisionId: string;
  readonly courseVersion: number;
}

interface LockedAcquiredWithLatestPublication {
  readonly revision: CatalogLearningAcquiredRevision;
  readonly latestPublication: Nullable<LatestCatalogPublication>;
}

interface EffectiveMinorRevisionCurrentSelectionUnavailableLookup {
  readonly outcome: 'CURRENT_SELECTION_UNAVAILABLE';
  readonly revision: null;
}

interface EffectiveMinorRevisionAcquiredRevisionUnavailableLookup {
  readonly outcome: 'ACQUIRED_REVISION_UNAVAILABLE';
  readonly revision: null;
}

interface EffectiveMinorRevisionResolvedLookup {
  readonly outcome: 'RESOLVED';
  readonly revision: EffectiveMinorRevision;
}

type EffectiveMinorRevisionLookup =
  | EffectiveMinorRevisionCurrentSelectionUnavailableLookup
  | EffectiveMinorRevisionAcquiredRevisionUnavailableLookup
  | EffectiveMinorRevisionResolvedLookup;

/** Reads the current authoritative selection only, so rolled-back branches cannot leak. */
export class TypeOrmEffectiveMinorRevisionRepository implements EffectiveMinorRevisionPort {
  private readonly entityManager: EntityManager;

  public constructor(source: DataSource | EntityManager) {
    this.entityManager = source instanceof DataSource ? source.manager : source;
  }

  public async resolve(query: EffectiveMinorRevisionQuery): Promise<EffectiveMinorRevision> {
    const result = await this.lookup(query);
    if (result.outcome === 'CURRENT_SELECTION_UNAVAILABLE')
      throw new Error('Catalog current selection is unavailable.');
    if (result.outcome === 'ACQUIRED_REVISION_UNAVAILABLE')
      throw new Error('Acquired Catalog revision is unavailable.');
    return result.revision;
  }

  /**
   * Supports fail-closed consumers that treat an inconsistent selection as an
   * unavailable snapshot while preserving the established throwing port.
   */
  public async resolveIfAvailable(
    query: EffectiveMinorRevisionQuery,
  ): Promise<Nullable<EffectiveMinorRevision>> {
    return (await this.lookup(query)).revision;
  }

  /** Verifies an exact current selection for a caller that already holds the Course lock. */
  public async hasCurrentSelection(courseId: string, revisionId: string): Promise<boolean> {
    const rows: unknown = await this.entityManager.query(
      `SELECT course.id AS "selectedCourseId", revision.id AS "selectedRevisionId"
         ${currentSelectionSource(this.schema())}
           AND course.id = $1`,
      [courseId, revisionId],
    );
    if (!Array.isArray(rows) || rows.length !== 1) return false;
    const row: unknown = rows[0];
    return (
      typeof row === 'object' &&
      row !== null &&
      'selectedCourseId' in row &&
      row.selectedCourseId === courseId &&
      'selectedRevisionId' in row &&
      row.selectedRevisionId === revisionId
    );
  }

  /**
   * Requires the Course UPDATE lock and trusted initial-marker history SHARE lock.
   * The Course lock fences history inserts, and the row mark locks only the acquired revision.
   */
  public async lockAcquiredWithLatestPublication(
    key: CatalogLearningAcquiredRevisionKey,
    projection: CatalogLearningProjection,
  ): Promise<Nullable<LockedAcquiredWithLatestPublication>> {
    const lookup = this.lockedAcquiredWithLatestPublicationQuery(key, projection);
    if (projection === 'LIST') {
      const rows = await lookup.getRawMany<CatalogLearningAcquiredRevision>();
      const [revision] = rows;
      if (rows.length !== 1 || revision === undefined) return null;
      return { revision, latestPublication: readLatestPublication(rows) };
    }
    const { entities, raw } = await lookup.getRawAndEntities<unknown>();
    const [revision] = entities;
    if (entities.length !== 1 || revision === undefined) return null;
    return { revision, latestPublication: readLatestPublication(raw) };
  }

  private lockedAcquiredWithLatestPublicationQuery(
    key: CatalogLearningAcquiredRevisionKey,
    projection: CatalogLearningProjection,
  ): SelectQueryBuilder<CourseRevisionEntity> {
    const { courseId, acquiredCourseRevisionId } = key;
    const histories = historyTable(this.schema());
    const lookup = this.entityManager
      .getRepository(CourseRevisionEntity)
      .createQueryBuilder('acquired');
    if (projection === 'LIST') {
      lookup
        .select('acquired.id', 'id')
        .addSelect('acquired.courseId', 'courseId')
        .addSelect('acquired.lifecycle', 'lifecycle')
        .addSelect('acquired.kind', 'kind');
    }
    return lookup
      .addSelect(
        `(SELECT json_build_object(
                  'revisionId', selection.published_revision_id,
                  'courseVersion', selection.course_version
                )
           FROM ${histories} selection
           WHERE selection.course_id = :courseId
             AND selection.course_version = (${latestHistoryVersion(histories, ':courseId')}))`,
        'latestPublication',
      )
      .where('acquired.id = :acquiredCourseRevisionId', { acquiredCourseRevisionId })
      .andWhere('acquired.courseId = :courseId', { courseId })
      .andWhere('acquired.lifecycle = :lifecycle', { lifecycle: 'ACCEPTED' })
      .take(1)
      .setLock('pessimistic_read', undefined, ['acquired']);
  }

  /** Evaluates current selection using the Course and acquired revision returned under lock. */
  public matchesLockedCurrentSelection(
    course: CourseEntity,
    acquired: CatalogLearningAcquiredRevision,
    latestPublication: Nullable<LatestCatalogPublication>,
  ): boolean {
    return (
      latestPublication !== null &&
      course.currentPublishedRevisionId === acquired.id &&
      acquired.courseId === course.id &&
      acquired.lifecycle === 'ACCEPTED' &&
      CURRENT_SELECTION_KINDS.some((kind) => kind === acquired.kind) &&
      latestPublication.revisionId === acquired.id &&
      latestPublication.courseVersion <= course.courseVersion
    );
  }

  private async lookup(query: EffectiveMinorRevisionQuery): Promise<EffectiveMinorRevisionLookup> {
    const schema = this.schema();
    const revisions = `"${schema}".catalog_course_revisions`;
    const rows = await this.entityManager.query(
      `WITH RECURSIVE current_selection AS (
         SELECT course.id AS course_id
         ${currentSelectionSource(schema)}
       ), active_lineage AS (
         SELECT revision.id, revision.course_id, revision.source_revision_id,
                revision.kind, revision.lifecycle, 0 AS depth, ARRAY[revision.id]::uuid[] AS ancestry
         FROM ${revisions} revision
         WHERE revision.id = $2
         UNION ALL
         SELECT parent.id, parent.course_id, parent.source_revision_id,
                parent.kind, parent.lifecycle, active_lineage.depth + 1,
                active_lineage.ancestry || parent.id
         FROM ${revisions} parent
         JOIN active_lineage ON parent.id = active_lineage.source_revision_id
         WHERE NOT parent.id = ANY(active_lineage.ancestry)
       )
       , acquired_node AS (
         SELECT depth FROM active_lineage WHERE id = $1
       ), barrier AS (
         SELECT max(node.depth) AS depth
         FROM active_lineage node, acquired_node
         WHERE node.depth < acquired_node.depth
           AND node.kind IN ('ADDITIVE','SUBSTANTIAL')
       ), minor_candidate AS (
       SELECT candidate.id, candidate.kind
       FROM active_lineage candidate
       JOIN current_selection selection ON selection.course_id = candidate.course_id
       CROSS JOIN acquired_node
       CROSS JOIN barrier
       WHERE candidate.kind = 'MINOR'
         AND candidate.lifecycle = 'ACCEPTED'
         AND candidate.depth < acquired_node.depth
         AND candidate.depth > COALESCE(barrier.depth, -1)
       ORDER BY candidate.depth ASC
       LIMIT 1
       ), resolved AS (
         SELECT candidate.id, candidate.kind, 0 AS priority
         FROM minor_candidate candidate
         UNION ALL
         SELECT acquired.id, acquired.kind, 1 AS priority
         FROM ${revisions} acquired
         JOIN current_selection selection ON selection.course_id = acquired.course_id
         WHERE acquired.id = $1
       )
       SELECT selection.course_id AS "selectedCourseId",
              resolved.id AS "effectiveRevisionId",
              resolved.kind AS "effectiveKind"
       FROM current_selection selection
       LEFT JOIN LATERAL (
         SELECT id, kind FROM resolved ORDER BY priority ASC LIMIT 1
       ) resolved ON TRUE`,
      [query.acquiredRevisionId, query.currentPublishedRevisionId],
    );
    if (rows.length !== 1) return { outcome: 'CURRENT_SELECTION_UNAVAILABLE', revision: null };
    const row = rows[0] as Optional<{ effectiveRevisionId?: unknown; effectiveKind?: unknown }>;
    const kind = CURRENT_SELECTION_KINDS.find((candidate) => candidate === row?.effectiveKind);
    if (kind !== undefined) {
      if (typeof row?.effectiveRevisionId !== 'string')
        return { outcome: 'ACQUIRED_REVISION_UNAVAILABLE', revision: null };
      return {
        outcome: 'RESOLVED',
        revision: { effectiveRevisionId: row.effectiveRevisionId, kind },
      };
    }
    return { outcome: 'ACQUIRED_REVISION_UNAVAILABLE', revision: null };
  }

  private schema(): string {
    const options = this.entityManager.connection.options;
    const schema = options.type === 'postgres' ? options.schema : undefined;
    if (typeof schema !== 'string')
      throw new Error('Catalog revisions require a PostgreSQL schema.');
    return schema;
  }
}

function currentSelectionSource(schema: string): string {
  const courses = `"${schema}".catalog_courses`;
  const revisions = `"${schema}".catalog_course_revisions`;
  const histories = historyTable(schema);
  return `FROM ${courses} course
         JOIN ${revisions} revision ON revision.id = $2 AND revision.course_id = course.id
         WHERE course.current_published_revision_id = $2
           AND revision.lifecycle = 'ACCEPTED'
           AND revision.kind IN (${CURRENT_SELECTION_KINDS.map((kind) => `'${kind}'`).join(',')})
           AND EXISTS (
             SELECT 1 FROM ${histories} selection
             WHERE selection.course_id = course.id
               AND selection.published_revision_id = revision.id
               AND selection.course_version = (
                 ${latestHistoryVersion(histories, 'course.id')}
               )
               AND selection.course_version <= course.course_version
           )`;
}

function historyTable(schema: string): string {
  return `"${schema}".catalog_course_publication_history`;
}

function latestHistoryVersion(histories: string, courseIdSql: string): string {
  return `SELECT max(latest.course_version) FROM ${histories} latest
                 WHERE latest.course_id = ${courseIdSql}`;
}

function readLatestPublication(rows: readonly unknown[]): Nullable<LatestCatalogPublication> {
  const [row] = rows;
  if (rows.length !== 1 || typeof row !== 'object' || row === null || !('latestPublication' in row))
    return null;
  const publication = row.latestPublication;
  if (
    typeof publication !== 'object' ||
    publication === null ||
    !('revisionId' in publication) ||
    typeof publication.revisionId !== 'string' ||
    !('courseVersion' in publication) ||
    typeof publication.courseVersion !== 'number' ||
    !Number.isSafeInteger(publication.courseVersion) ||
    publication.courseVersion < 1
  )
    return null;
  return { revisionId: publication.revisionId, courseVersion: publication.courseVersion };
}
