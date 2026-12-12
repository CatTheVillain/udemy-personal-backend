import type { Nullable } from '#shared/types/absence.types';
import type { ExpirySelectionCursor } from '../../application/contracts/attempt-reservation.contracts';
import type {
  DispatchCommerceOutboxInput,
  DispatchCommerceOutboxResult,
} from '../../application/contracts/dispatch-commerce-outbox.contracts';
import type { Clock } from '../../application/contracts/provision-funding-account.contracts';
import type {
  ReconcileExpiredReservationsPageInput,
  ReconcileExpiredReservationsPageResult,
} from '../../application/contracts/reconcile-expired-reservations.contracts';

const COMMERCE_POLL_INTERVAL_MS = 1_000;
const COMMERCE_POLL_BATCH_LIMIT = 20;

interface CommerceBackgroundWorkerLogger {
  error(message: string): void;
}

interface CommerceBackgroundReconciler {
  reconcilePage(
    input: ReconcileExpiredReservationsPageInput,
  ): Promise<ReconcileExpiredReservationsPageResult>;
}

interface CommerceBackgroundDispatcher {
  execute(input: DispatchCommerceOutboxInput): Promise<DispatchCommerceOutboxResult>;
}

export interface CommerceBackgroundWorkerDependencies {
  readonly reconciliation: CommerceBackgroundReconciler;
  readonly dispatcher: CommerceBackgroundDispatcher;
  readonly clock: Clock;
  readonly logger: CommerceBackgroundWorkerLogger;
}

/** Runs one reconciliation page and one outbox batch per tick after server startup. */
export class CommerceBackgroundWorker {
  private started = false;
  private timer: Nullable<NodeJS.Timeout> = null;
  private inFlight: Nullable<Promise<void>> = null;
  private expiryCursor: Nullable<ExpirySelectionCursor> = null;

  public constructor(private readonly dependencies: CommerceBackgroundWorkerDependencies) {}

  /** Starts ticking only when the server bootstrap has successfully opened its listener. */
  public start(): void {
    if (this.started) return;
    this.started = true;
    this.schedule();
  }

  /** Stops future ticks and lets the currently running batch conclude before shutdown. */
  public async onModuleDestroy(): Promise<void> {
    this.started = false;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    await this.inFlight;
  }

  private schedule(): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      this.inFlight = this.tick().finally(() => {
        this.inFlight = null;
        if (this.started) this.schedule();
      });
    }, COMMERCE_POLL_INTERVAL_MS);
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    const { clock, dispatcher, logger, reconciliation } = this.dependencies;
    try {
      const page = await reconciliation.reconcilePage({
        selectionNow: clock.now(),
        limit: COMMERCE_POLL_BATCH_LIMIT,
        ...(this.expiryCursor === null ? {} : { after: this.expiryCursor }),
      });
      this.expiryCursor = page.next;
      if (page.result.failures > 0) logger.error('Commerce expiry reconciliation had failures.');
    } catch {
      logger.error('Commerce expiry reconciliation batch did not complete.');
    }

    if (!this.started) return;
    try {
      await dispatcher.execute({ now: clock.now(), limit: COMMERCE_POLL_BATCH_LIMIT });
    } catch {
      logger.error('Commerce outbox dispatch batch did not complete.');
    }
  }
}
