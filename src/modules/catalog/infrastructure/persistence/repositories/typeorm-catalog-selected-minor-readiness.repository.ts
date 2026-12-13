import type { EntityManager } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import type { CatalogMediaBindingKey } from '../../../application/contracts/catalog-media-binding.contracts';
import { catalogPostgresSchema } from './catalog-postgres-schema';

export interface CatalogSelectedMinorReadinessRow {
  readonly contentProvenanceId: Nullable<string>;
  readonly mediaSourceKind: Nullable<string>;
  readonly receiptSnapshotId: Nullable<string>;
  readonly producerOriginMatches: Nullable<boolean>;
  readonly state: Nullable<string>;
  readonly attempts: Nullable<number>;
  readonly lastOutcome: Nullable<string>;
  readonly retryAtFinite: Nullable<boolean>;
  readonly completedAtFinite: Nullable<boolean>;
  readonly abiVersion: Nullable<string>;
  readonly factsDigest: Nullable<string>;
  readonly membershipCount: Nullable<number>;
  readonly bindingCount: Nullable<number>;
  readonly absenceCount: Nullable<number>;
  readonly sealSnapshotId: Nullable<string>;
  readonly sealMembershipCount: Nullable<number>;
  readonly sealBindingCount: Nullable<number>;
  readonly sealAbsenceCount: Nullable<number>;
}

/** Projects one exact lesson and its producer evidence on the caller's manager. */
export class TypeOrmCatalogSelectedMinorReadinessRepository {
  public constructor(private readonly manager: EntityManager) {}

  public async findExact(
    key: CatalogMediaBindingKey,
  ): Promise<Nullable<CatalogSelectedMinorReadinessRow>> {
    const schema = catalogPostgresSchema(this.manager);
    const [row] = await this.manager.query<CatalogSelectedMinorReadinessRow[]>(
      `/* catalog-selected-minor-readiness-exact */
       SELECT lesson.content_provenance_id AS "contentProvenanceId",
              lesson.media_source_kind AS "mediaSourceKind",
              receipt.catalog_snapshot_id AS "receiptSnapshotId",
              (receipt.course_id = revision.course_id
               AND origin.course_id = revision.course_id
               AND origin.published_revision_id = revision.id
               AND origin.transition_kind = 'LATER_PUBLICATION'
               AND NOT EXISTS (
                 SELECT 1 FROM ${schema}.catalog_course_publication_history prior
                 WHERE prior.published_revision_id = revision.id
                   AND prior.course_id = revision.course_id
                   AND prior.transition_kind = 'LATER_PUBLICATION'
                   AND prior.course_version < origin.course_version
               )) AS "producerOriginMatches",
              receipt.state AS "state", receipt.attempts AS "attempts",
              receipt.last_outcome AS "lastOutcome",
              isfinite(receipt.next_attempt_at) AS "retryAtFinite",
              isfinite(receipt.completed_at) AS "completedAtFinite",
              receipt.abi_version AS "abiVersion", receipt.facts_digest AS "factsDigest",
              receipt.membership_count AS "membershipCount", receipt.binding_count AS "bindingCount",
              receipt.absence_count AS "absenceCount", seal.catalog_snapshot_id AS "sealSnapshotId",
              seal.membership_count AS "sealMembershipCount", seal.binding_count AS "sealBindingCount",
              seal.absence_count AS "sealAbsenceCount"
       FROM ${schema}.catalog_course_revision_lessons lesson
       JOIN ${schema}.catalog_course_revisions revision ON revision.id = lesson.course_revision_id
       LEFT JOIN ${schema}.catalog_media_binding_preparation_receipts receipt
         ON receipt.catalog_snapshot_id = revision.id
       LEFT JOIN ${schema}.catalog_course_publication_history origin
         ON origin.id = receipt.publication_history_id
       LEFT JOIN ${schema}.catalog_media_binding_seals seal
         ON receipt.state = 'COMPLETE' AND seal.catalog_snapshot_id = revision.id
       WHERE lesson.course_revision_id = $1 AND lesson.stable_lesson_id = $2`,
      [key.catalogSnapshotId, key.stableLessonId],
    );
    return row ?? null;
  }
}
