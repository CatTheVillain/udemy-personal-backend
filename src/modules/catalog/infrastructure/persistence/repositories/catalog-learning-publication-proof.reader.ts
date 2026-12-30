import type { EntityManager } from 'typeorm';

import type { CatalogLearningAcquiredRevisionKey } from '../../../application/contracts/catalog-learning-snapshot.contracts';
import type { Optional } from '#shared/types/absence.types';

const MAX_PAGE_PROOF_KEYS = 50;

export type HasCatalogLearningPagePublicationProof = (
  key: CatalogLearningAcquiredRevisionKey,
) => Promise<boolean>;

/** Owns the scalar and page reads of immutable Catalog publication evidence. */
export class CatalogLearningPublicationProofReader {
  public constructor(private readonly entityManager: EntityManager) {}

  public async isSealedAndPublished(courseId: string, revisionId: string): Promise<boolean> {
    const rows: unknown = await this.entityManager.query(
      sealedAndPublishedSelection(this.schema(), '$1', '$2'),
      [courseId, revisionId],
    );
    return Array.isArray(rows) && rows.length === 1;
  }

  /** Lazily loads one set of positives when the caller reaches the original proof read. */
  public forPage(
    keys: readonly CatalogLearningAcquiredRevisionKey[],
  ): Optional<HasCatalogLearningPagePublicationProof> {
    const requested = new Map(keys.map((key) => [pairKey(key), key]));
    if (requested.size === 0 || requested.size > MAX_PAGE_PROOF_KEYS) return undefined;
    let positiveKeys: Optional<Promise<ReadonlySet<string>>>;
    return async (key) => {
      const lookup = pairKey(key);
      if (!requested.has(lookup)) return false;
      positiveKeys ??= this.readPositiveKeys(requested);
      return (await positiveKeys).has(lookup);
    };
  }

  private async readPositiveKeys(
    requested: ReadonlyMap<string, CatalogLearningAcquiredRevisionKey>,
  ): Promise<ReadonlySet<string>> {
    const keys = [...requested.values()];
    const selection = sealedAndPublishedSelection(
      this.schema(),
      'requested.course_id',
      'requested.revision_id',
    );
    const rows: unknown = await this.entityManager.query(
      `SELECT requested.course_id AS "courseId",
              requested.revision_id AS "acquiredCourseRevisionId"
       FROM unnest($1::uuid[], $2::uuid[]) AS requested(course_id, revision_id)
       WHERE EXISTS (${selection})`,
      [keys.map((key) => key.courseId), keys.map((key) => key.acquiredCourseRevisionId)],
    );
    return readRequestedPositiveKeys(rows, requested);
  }

  private schema(): string {
    const options = this.entityManager.connection.options;
    const schema = options.type === 'postgres' ? options.schema : undefined;
    if (typeof schema !== 'string')
      throw new Error('Catalog snapshots require a PostgreSQL schema.');
    return schema;
  }
}

function sealedAndPublishedSelection(
  schema: string,
  courseIdSql: string,
  revisionIdSql: string,
): string {
  return `SELECT 1 FROM "${schema}".catalog_course_revision_membership_seals seal
       WHERE seal.course_revision_id = ${revisionIdSql}
         AND EXISTS (
           SELECT 1 FROM "${schema}".catalog_course_publication_history history
           WHERE history.course_id = ${courseIdSql} AND history.published_revision_id = ${revisionIdSql}
         )`;
}

function readRequestedPositiveKeys(
  rows: unknown,
  requested: ReadonlyMap<string, CatalogLearningAcquiredRevisionKey>,
): ReadonlySet<string> {
  if (!Array.isArray(rows) || rows.length > requested.size) return new Set();
  const positiveKeys = new Set<string>();
  for (const row of rows as readonly unknown[]) {
    if (!isAcquiredRevisionKey(row)) return new Set();
    const key = pairKey(row);
    if (!requested.has(key) || positiveKeys.has(key)) return new Set();
    positiveKeys.add(key);
  }
  return positiveKeys;
}

function isAcquiredRevisionKey(row: unknown): row is CatalogLearningAcquiredRevisionKey {
  return (
    typeof row === 'object' &&
    row !== null &&
    'courseId' in row &&
    typeof row.courseId === 'string' &&
    'acquiredCourseRevisionId' in row &&
    typeof row.acquiredCourseRevisionId === 'string'
  );
}

function pairKey(key: CatalogLearningAcquiredRevisionKey): string {
  return `${key.courseId}:${key.acquiredCourseRevisionId}`;
}
