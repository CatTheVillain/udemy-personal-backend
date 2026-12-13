import type {
  CatalogMediaBindingPreparationCursor,
  CatalogMediaBindingPreparationDiscoveryCursor,
  CatalogMediaBindingPreparationDiscoveryHint,
  CatalogMediaBindingPreparationDueState,
  CatalogMediaBindingPreparationHint,
  CatalogMediaBindingPreparationIdentity,
  CatalogMediaBindingPreparationState,
} from '../../../application/contracts/catalog-media-binding-preparation.contracts';
import { CatalogMediaBindingInvariantError } from '../../../application/contracts/catalog-media-binding.contracts';

export interface CatalogMediaBindingPreparationIdentityRow {
  readonly catalog_snapshot_id: string;
  readonly course_id: string;
  readonly publication_history_id: string;
}

export interface CatalogMediaBindingPreparationDiscoveryCursorRow {
  readonly publication_history_id: string;
  readonly published_at: string;
}

export interface CatalogMediaBindingPreparationDiscoveryRow
  extends
    CatalogMediaBindingPreparationIdentityRow,
    CatalogMediaBindingPreparationDiscoveryCursorRow {}

export interface CatalogMediaBindingPreparationDiscoveryWindowRow extends CatalogMediaBindingPreparationDiscoveryCursorRow {
  readonly inspected_count: number;
  readonly hints: readonly CatalogMediaBindingPreparationDiscoveryRow[];
}

export interface CatalogMediaBindingPreparationDueCursorRow {
  readonly catalog_snapshot_id: string;
  readonly due_at: string;
}

export interface CatalogMediaBindingPreparationDueRow
  extends CatalogMediaBindingPreparationIdentityRow, CatalogMediaBindingPreparationDueCursorRow {
  readonly state: CatalogMediaBindingPreparationState;
  readonly attempts: number;
}

export const CATALOG_MEDIA_BINDING_PREPARATION_DUE_STATES_SQL =
  "'PENDING', 'RETRY_NOT_READY', 'RETRY_UNAVAILABLE'";

export class CatalogMediaBindingPreparationReceiptMapper {
  public toDiscoveryCursor(
    row: CatalogMediaBindingPreparationDiscoveryCursorRow,
  ): CatalogMediaBindingPreparationDiscoveryCursor {
    return { publicationHistoryId: row.publication_history_id, publishedAt: row.published_at };
  }

  public toDiscoveryHint(
    row: CatalogMediaBindingPreparationDiscoveryRow,
  ): CatalogMediaBindingPreparationDiscoveryHint {
    return { ...this.toIdentity(row), ...this.toDiscoveryCursor(row) };
  }

  public toDueCursor(
    row: CatalogMediaBindingPreparationDueCursorRow,
  ): CatalogMediaBindingPreparationCursor {
    return { catalogSnapshotId: row.catalog_snapshot_id, dueAt: row.due_at };
  }

  public toHint(row: CatalogMediaBindingPreparationDueRow): CatalogMediaBindingPreparationHint {
    if (!isDueState(row.state)) throw new CatalogMediaBindingInvariantError('SEALED_ROW_CORRUPT');
    return {
      ...this.toIdentity(row),
      ...this.toDueCursor(row),
      state: row.state,
      attempts: row.attempts,
    };
  }

  private toIdentity(
    row: CatalogMediaBindingPreparationIdentityRow,
  ): CatalogMediaBindingPreparationIdentity {
    return {
      catalogSnapshotId: row.catalog_snapshot_id,
      courseId: row.course_id,
      publicationHistoryId: row.publication_history_id,
    };
  }
}

function isDueState(
  state: CatalogMediaBindingPreparationState,
): state is CatalogMediaBindingPreparationDueState {
  return state === 'PENDING' || state === 'RETRY_NOT_READY' || state === 'RETRY_UNAVAILABLE';
}
