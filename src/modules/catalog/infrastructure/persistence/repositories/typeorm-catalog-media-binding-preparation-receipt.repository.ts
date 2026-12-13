import { EntityManager, Repository } from 'typeorm';

import type { Nullable, Optional } from '#shared/types/absence.types';

import {
  CATALOG_MEDIA_BINDING_PREPARATION_DISCOVERY_LIMIT as DISCOVERY_LIMIT,
  CATALOG_MEDIA_BINDING_PREPARATION_DUE_LIMIT as DUE_HINT_LIMIT,
  type CatalogMediaBindingPreparationCompletion,
  type CatalogMediaBindingPreparationCursor,
  type CatalogMediaBindingPreparationDiscoveryCursor,
  type CatalogMediaBindingPreparationDiscoveryHint,
  type CatalogMediaBindingPreparationFailure,
  type CatalogMediaBindingPreparationHint,
  type CatalogMediaBindingPreparationIdentity,
} from '../../../application/contracts/catalog-media-binding-preparation.contracts';
import { CatalogMediaBindingInvariantError } from '../../../application/contracts/catalog-media-binding.contracts';
import { CatalogMediaBindingPreparationReceiptEntity } from '../entities/catalog-media-binding-preparation-receipt.entity';
import {
  CATALOG_MEDIA_BINDING_PREPARATION_DUE_STATES_SQL as DUE_STATES,
  CatalogMediaBindingPreparationReceiptMapper,
  type CatalogMediaBindingPreparationDiscoveryCursorRow,
  type CatalogMediaBindingPreparationDiscoveryRow,
  type CatalogMediaBindingPreparationDueCursorRow,
  type CatalogMediaBindingPreparationDueRow,
} from '../mappers/catalog-media-binding-preparation-receipt.mapper';
import { catalogPostgresSchema } from './catalog-postgres-schema';

/** Reads unclaimed hints and persists state changes within the supplied manager. */
export class TypeOrmCatalogMediaBindingPreparationReceiptRepository {
  private readonly rows: Repository<CatalogMediaBindingPreparationReceiptEntity>;
  private readonly schema: string;
  private readonly table: string;
  private readonly mapper = new CatalogMediaBindingPreparationReceiptMapper();

  public constructor(private readonly manager: EntityManager) {
    this.rows = manager.getRepository(CatalogMediaBindingPreparationReceiptEntity);
    this.schema = catalogPostgresSchema(manager);
    this.table = `${this.schema}.catalog_media_binding_preparation_receipts`;
  }

  /** Captures the last currently eligible history key without claiming it. */
  public async findUnreceiptedUpperBound(): Promise<
    Nullable<CatalogMediaBindingPreparationDiscoveryCursor>
  > {
    const [row] = await this.manager.query<CatalogMediaBindingPreparationDiscoveryCursorRow[]>(
      `SELECT history.id AS publication_history_id, history.published_at::text AS published_at
       ${this.unreceiptedSource()}
       ORDER BY history.published_at DESC, history.id DESC LIMIT 1`,
    );
    return row === undefined ? null : this.mapper.toDiscoveryCursor(row);
  }

  public async findUnreceipted(
    after: Nullable<CatalogMediaBindingPreparationDiscoveryCursor>,
    through: Nullable<CatalogMediaBindingPreparationDiscoveryCursor>,
  ): Promise<readonly CatalogMediaBindingPreparationDiscoveryHint[]> {
    const rows = await this.manager.query<CatalogMediaBindingPreparationDiscoveryRow[]>(
      `SELECT history.published_revision_id AS catalog_snapshot_id, history.course_id,
              history.id AS publication_history_id, history.published_at::text AS published_at
        ${this.unreceiptedSource()}
          AND ($2::timestamptz IS NULL OR
               (history.published_at, history.id) > ($2::timestamptz, $3::uuid))
          AND ($4::timestamptz IS NULL OR
               (history.published_at, history.id) <= ($4::timestamptz, $5::uuid))
        ORDER BY history.published_at, history.id LIMIT $1`,
      [
        DISCOVERY_LIMIT,
        after?.publishedAt ?? null,
        after?.publicationHistoryId ?? null,
        through?.publishedAt ?? null,
        through?.publicationHistoryId ?? null,
      ],
    );
    return rows.map((row) => this.mapper.toDiscoveryHint(row));
  }

  public async materialize(identity: CatalogMediaBindingPreparationIdentity): Promise<void> {
    // The insert guard reads immutable facts and the FK references history only, never Course.
    await this.manager.query(
      `INSERT INTO ${this.table} (catalog_snapshot_id, course_id, publication_history_id)
       VALUES ($1, $2, $3) ON CONFLICT (catalog_snapshot_id) DO NOTHING`,
      [identity.catalogSnapshotId, identity.courseId, identity.publicationHistoryId],
    );
  }

  /** Captures the last currently due key using database time and a fresh read. */
  public async findDueUpperBound(): Promise<Nullable<CatalogMediaBindingPreparationCursor>> {
    const [row] = await this.manager.query<CatalogMediaBindingPreparationDueCursorRow[]>(
      `SELECT catalog_snapshot_id, next_attempt_at::text AS due_at
       ${this.dueSource()}
       ORDER BY next_attempt_at DESC, catalog_snapshot_id DESC LIMIT 1`,
    );
    return row === undefined ? null : this.mapper.toDueCursor(row);
  }

  /** Null means the captured range was empty. An omitted bound serves a direct, single-page read. */
  public async findDue(
    after: Nullable<CatalogMediaBindingPreparationCursor>,
    through: Optional<Nullable<CatalogMediaBindingPreparationCursor>>,
  ): Promise<readonly CatalogMediaBindingPreparationHint[]> {
    const rows = await this.manager.query<CatalogMediaBindingPreparationDueRow[]>(
      `SELECT catalog_snapshot_id, course_id, publication_history_id, state, attempts,
              next_attempt_at::text AS due_at
        ${this.dueSource()}
          AND ($2::timestamptz IS NULL OR
               (next_attempt_at, catalog_snapshot_id) > ($2::timestamptz, $3::uuid))
          AND ($6::boolean OR
               (next_attempt_at, catalog_snapshot_id) <= ($4::timestamptz, $5::uuid))
        ORDER BY next_attempt_at, catalog_snapshot_id LIMIT $1`,
      [
        DUE_HINT_LIMIT,
        after?.dueAt ?? null,
        after?.catalogSnapshotId ?? null,
        through?.dueAt ?? null,
        through?.catalogSnapshotId ?? null,
        through === undefined,
      ],
    );
    return rows.map((row) => this.mapper.toHint(row));
  }

  /** Must run after the caller has locked Course. A terminal or deferred hint is a skip. */
  public async lockDue(
    catalogSnapshotId: string,
  ): Promise<Nullable<CatalogMediaBindingPreparationHint>> {
    const row = await this.rows
      .createQueryBuilder('receipt')
      .select('receipt.catalogSnapshotId', 'catalog_snapshot_id')
      .addSelect('receipt.courseId', 'course_id')
      .addSelect('receipt.publicationHistoryId', 'publication_history_id')
      .addSelect('receipt.state', 'state')
      .addSelect('receipt.attempts', 'attempts')
      .addSelect('CAST(receipt.nextAttemptAt AS text)', 'due_at')
      .where('receipt.catalogSnapshotId = :catalogSnapshotId', { catalogSnapshotId })
      .andWhere(`receipt.state IN (${DUE_STATES})`)
      .andWhere('receipt.nextAttemptAt <= clock_timestamp()')
      .setLock('pessimistic_write')
      .getRawOne<CatalogMediaBindingPreparationDueRow>();
    return row === undefined ? null : this.mapper.toHint(row);
  }

  public async complete(input: CatalogMediaBindingPreparationCompletion): Promise<void> {
    const { observed, fingerprint } = input;
    const rows = await this.manager.query<unknown[]>(
      `WITH completed AS (
         UPDATE ${this.table}
            SET state = 'COMPLETE', last_outcome = 'COMPLETE', attempts = attempts + 1,
                next_attempt_at = NULL, completed_at = clock_timestamp(),
                abi_version = $4, facts_digest = $5, membership_count = $6,
                binding_count = $7, absence_count = $8
          WHERE catalog_snapshot_id = $1 AND state = $2 AND attempts = $3
          RETURNING 1
       ) SELECT * FROM completed`,
      [
        observed.catalogSnapshotId,
        observed.state,
        observed.attempts,
        fingerprint.abiVersion,
        fingerprint.factsDigest,
        fingerprint.membershipCount,
        fingerprint.bindingCount,
        fingerprint.absenceCount,
      ],
    );
    if (rows.length !== 1) throw new CatalogMediaBindingInvariantError('SEALED_ROW_CORRUPT');
  }

  /** This write is independent of the rolled-back attempt and never locks Course. */
  public async recordFailure(failure: CatalogMediaBindingPreparationFailure): Promise<void> {
    const { observed, outcome } = failure;
    await this.manager.query(
      `UPDATE ${this.table}
          SET state = CASE $4::text WHEN 'NOT_READY' THEN 'RETRY_NOT_READY'
                                   WHEN 'UNAVAILABLE' THEN 'RETRY_UNAVAILABLE'
                                   ELSE 'INTEGRITY_UNAVAILABLE' END,
              last_outcome = $4, attempts = attempts + 1,
              next_attempt_at = CASE WHEN $4 = 'INTEGRITY_UNAVAILABLE' THEN NULL
                ELSE clock_timestamp() + make_interval(secs => LEAST(300, 5 * (1 << LEAST(attempts, 6)))) END
        WHERE catalog_snapshot_id = $1 AND state = $2 AND attempts = $3
          AND state IN (${DUE_STATES})`,
      [observed.catalogSnapshotId, observed.state, observed.attempts, outcome],
    );
  }

  private unreceiptedSource(): string {
    return `FROM ${this.schema}.catalog_course_publication_history history
        JOIN ${this.schema}.catalog_course_revisions revision
          ON (revision.id, revision.course_id) = (history.published_revision_id, history.course_id)
       WHERE history.transition_kind = 'LATER_PUBLICATION'
         AND revision.lifecycle = 'ACCEPTED' AND revision.kind = 'MINOR'
         AND NOT EXISTS (
           SELECT 1 FROM ${this.table} receipt
            WHERE receipt.catalog_snapshot_id = history.published_revision_id
         )
         AND NOT EXISTS (
           SELECT 1 FROM ${this.schema}.catalog_course_publication_history prior
            WHERE prior.published_revision_id = history.published_revision_id
              AND prior.course_id = history.course_id
              AND prior.transition_kind = 'LATER_PUBLICATION'
              AND prior.course_version < history.course_version
         )`;
  }

  private dueSource(): string {
    return `FROM ${this.table}
       WHERE state IN (${DUE_STATES})
         AND next_attempt_at <= (SELECT clock_timestamp())`;
  }
}
