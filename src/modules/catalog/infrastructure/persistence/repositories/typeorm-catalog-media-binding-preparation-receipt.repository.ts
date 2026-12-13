import { EntityManager, Repository } from 'typeorm';

import type { Nullable, Optional } from '#shared/types/absence.types';

import {
  CATALOG_MEDIA_BINDING_PREPARATION_DISCOVERY_LIMIT as DISCOVERY_LIMIT,
  CATALOG_MEDIA_BINDING_PREPARATION_DUE_LIMIT as DUE_HINT_LIMIT,
  type CatalogMediaBindingPreparationCompletion,
  type CatalogMediaBindingPreparationCursor,
  type CatalogMediaBindingPreparationDiscoveryCursor,
  type CatalogMediaBindingPreparationDiscoveryPage,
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
  type CatalogMediaBindingPreparationDiscoveryWindowRow,
  type CatalogMediaBindingPreparationDueCursorRow,
  type CatalogMediaBindingPreparationDueRow,
} from '../mappers/catalog-media-binding-preparation-receipt.mapper';
import { catalogPostgresSchema } from './catalog-postgres-schema';

const DISCOVERY_WINDOW_LIMIT = 128;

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

  /** Captures the last raw LATER history key for the current process-local pass. */
  public async findDiscoveryUpperBound(): Promise<
    Nullable<CatalogMediaBindingPreparationDiscoveryCursor>
  > {
    const [row] = await this.manager.query<CatalogMediaBindingPreparationDiscoveryCursorRow[]>(
      `SELECT history.id AS publication_history_id, history.published_at::text AS published_at
       FROM ${this.schema}.catalog_course_publication_history history
       WHERE history.transition_kind = 'LATER_PUBLICATION'
       ORDER BY history.published_at DESC, history.id DESC LIMIT 1`,
    );
    return row === undefined ? null : this.mapper.toDiscoveryCursor(row);
  }

  public async scanUnreceipted(
    after: Nullable<CatalogMediaBindingPreparationDiscoveryCursor>,
    through: Nullable<CatalogMediaBindingPreparationDiscoveryCursor>,
  ): Promise<CatalogMediaBindingPreparationDiscoveryPage> {
    const parameters: (number | string)[] = [DISCOVERY_WINDOW_LIMIT, DISCOVERY_LIMIT];
    const bounds: string[] = [];
    if (after !== null) {
      parameters.push(after.publishedAt, after.publicationHistoryId);
      bounds.push('AND (history.published_at, history.id) > ($3::timestamptz, $4::uuid)');
    }
    if (through !== null) {
      const timestamp = parameters.length + 1;
      parameters.push(through.publishedAt, through.publicationHistoryId);
      bounds.push(
        `AND (history.published_at, history.id) <= ($${timestamp}::timestamptz, $${timestamp + 1}::uuid)`,
      );
    }
    // Apply the indexed window before eligibility and use scalar per-key existence probes.
    const [page] = await this.manager.query<CatalogMediaBindingPreparationDiscoveryWindowRow[]>(
      `WITH history_window AS MATERIALIZED (
         SELECT history.id, history.published_at, history.published_revision_id,
                history.course_id, history.course_version
         FROM ${this.schema}.catalog_course_publication_history history
         WHERE history.transition_kind = 'LATER_PUBLICATION' ${bounds.join(' ')}
         ORDER BY history.published_at, history.id LIMIT $1
       ), candidates AS (
         SELECT history.*
         FROM history_window history
         WHERE (SELECT 1 FROM ${this.table} receipt
                WHERE receipt.catalog_snapshot_id = history.published_revision_id LIMIT 1) IS NULL
           AND (SELECT 1 FROM ${this.schema}.catalog_course_revisions revision
                WHERE (revision.id, revision.course_id) = (history.published_revision_id, history.course_id)
                  AND revision.lifecycle = 'ACCEPTED' AND revision.kind = 'MINOR' LIMIT 1) IS NOT NULL
           AND (SELECT 1 FROM ${this.schema}.catalog_course_publication_history prior
                WHERE prior.published_revision_id = history.published_revision_id
                  AND prior.course_id = history.course_id
                  AND prior.transition_kind = 'LATER_PUBLICATION'
                  AND prior.course_version < history.course_version LIMIT 1) IS NULL
         ORDER BY history.published_at, history.id LIMIT $2
       )
       SELECT scan_end.id AS publication_history_id, scan_end.published_at::text AS published_at,
              (SELECT count(*)::integer FROM history_window) AS inspected_count,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'catalog_snapshot_id', candidate.published_revision_id,
                  'course_id', candidate.course_id,
                  'publication_history_id', candidate.id,
                  'published_at', candidate.published_at::text
                ) ORDER BY candidate.published_at, candidate.id)
                FROM candidates candidate
              ), '[]'::json) AS hints
       FROM (
         SELECT history.id, history.published_at FROM history_window history
         ORDER BY history.published_at DESC, history.id DESC LIMIT 1
       ) scan_end`,
      parameters,
    );
    if (page === undefined) return { hints: [], next: null };
    const lastOffered = page.hints[DISCOVERY_LIMIT - 1];
    const next =
      lastOffered === undefined && page.inspected_count < DISCOVERY_WINDOW_LIMIT
        ? null
        : this.mapper.toDiscoveryCursor(lastOffered ?? page);
    return { hints: page.hints.map((row) => this.mapper.toDiscoveryHint(row)), next };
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

  private dueSource(): string {
    return `FROM ${this.table}
       WHERE state IN (${DUE_STATES})
         AND next_attempt_at <= (SELECT clock_timestamp())`;
  }
}
