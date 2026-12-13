import type { Nullable } from '#shared/types/absence.types';

import {
  CATALOG_MEDIA_BINDING_PREPARATION_DISCOVERY_LIMIT as DISCOVERY_LIMIT,
  CATALOG_MEDIA_BINDING_PREPARATION_DUE_LIMIT as DUE_LIMIT,
  type CatalogMediaBindingPreparationCursor,
  type CatalogMediaBindingPreparationDiscoveryCursor,
  type CatalogMediaBindingPreparationHint,
  type CatalogMediaBindingPreparationPass,
} from '../../application/contracts/catalog-media-binding-preparation.contracts';
import type { CatalogMediaBindingPreparationPort } from '../../application/interfaces/catalog-media-binding-preparation.ports';

const POLL_INTERVAL_MS = 1_000;

type WorkerState = 'IDLE' | 'RUNNING' | 'STOPPED';

interface CatalogMediaBindingPreparationWorkerLogger {
  error(message: string): void;
}

export interface CatalogMediaBindingPreparationWorkerDependencies {
  readonly preparation: CatalogMediaBindingPreparationPort;
  readonly logger: CatalogMediaBindingPreparationWorkerLogger;
}

/** Reconciles committed exact Catalog revisions in one bounded local background loop. */
export class CatalogMediaBindingPreparationWorker {
  private state: WorkerState = 'IDLE';
  private discoveryPass: Nullable<
    CatalogMediaBindingPreparationPass<CatalogMediaBindingPreparationDiscoveryCursor>
  > = null;
  private duePass: Nullable<
    CatalogMediaBindingPreparationPass<CatalogMediaBindingPreparationCursor>
  > = null;
  private timer: Nullable<NodeJS.Timeout> = null;
  private inFlight: Nullable<Promise<void>> = null;

  public constructor(
    private readonly dependencies: CatalogMediaBindingPreparationWorkerDependencies,
  ) {}

  /** Starts the local timer once bootstrap has opened its listener. */
  public start(): void {
    if (this.state !== 'IDLE') return;
    this.state = 'RUNNING';
    this.schedule();
  }

  /** Cancels future work and drains the current operation before dependencies shut down. */
  public async onModuleDestroy(): Promise<void> {
    this.state = 'STOPPED';
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    await this.inFlight;
  }

  private schedule(): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      this.inFlight = this.sweep().finally(() => {
        this.inFlight = null;
        if (this.state === 'RUNNING') this.schedule();
      });
    }, POLL_INTERVAL_MS);
    this.timer.unref();
  }

  private async sweep(): Promise<void> {
    await this.materializeEligible();
    if (this.state === 'RUNNING') await this.reconcileDue();
  }

  private async materializeEligible(): Promise<void> {
    const { preparation, logger } = this.dependencies;
    try {
      if (this.discoveryPass === null) {
        const through = await preparation.findUnreceiptedUpperBound();
        if (through === null || this.state !== 'RUNNING') return;
        this.discoveryPass = { through, after: null };
      }
      const pass = this.discoveryPass;
      const hints = await preparation.findUnreceipted(pass.after, pass.through);
      for (const hint of hints) {
        if (this.state !== 'RUNNING') break;
        // An INSERT failure leaves this history eligible for the next pass.
        pass.after = {
          publishedAt: hint.publishedAt,
          publicationHistoryId: hint.publicationHistoryId,
        };
        try {
          await preparation.materialize(hint);
        } catch {
          logger.error('Catalog Media preparation receipt materialization failed.');
        }
      }
      if (hints.length < DISCOVERY_LIMIT) this.discoveryPass = null;
    } catch {
      logger.error('Catalog Media preparation discovery failed.');
    }
  }

  private async reconcileDue(): Promise<void> {
    const { preparation, logger } = this.dependencies;
    try {
      if (this.duePass === null) {
        const through = await preparation.findDueUpperBound();
        if (this.state !== 'RUNNING') return;
        if (through !== null) this.duePass = { through, after: null };
      }
      const pass = this.duePass;
      const hints = await preparation.findDue(pass?.after ?? null, pass?.through ?? null);
      if (pass === null) return;
      for (const hint of hints) {
        if (this.state !== 'RUNNING') break;
        // A skipped hint or failed retry write must not hold this place in the local sweep.
        pass.after = { dueAt: hint.dueAt, catalogSnapshotId: hint.catalogSnapshotId };
        await this.attempt(hint);
      }
      if (hints.length < DUE_LIMIT) this.duePass = null;
    } catch {
      logger.error('Catalog Media preparation due selection failed.');
    }
  }

  private async attempt(hint: CatalogMediaBindingPreparationHint): Promise<void> {
    const { preparation, logger } = this.dependencies;
    try {
      const result = await preparation.attempt(hint);
      if (result.kind === 'FAILED') {
        await preparation.recordFailure({ observed: result.observed, outcome: result.outcome });
      }
    } catch {
      logger.error('Catalog Media preparation attempt or retry bookkeeping failed.');
    }
  }
}
