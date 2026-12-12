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

interface CommercePoll {
  readonly run: () => Promise<void>;
  timer: Nullable<NodeJS.Timeout>;
  inFlight: Nullable<Promise<void>>;
}

/** Polls bounded reconciliation pages and outbox batches independently after server startup. */
export class CommerceBackgroundWorker {
  private started = false;
  private expiryCursor: Nullable<ExpirySelectionCursor> = null;
  private readonly polls: ReadonlyArray<CommercePoll> = [
    { run: () => this.reconcile(), timer: null, inFlight: null },
    { run: () => this.dispatch(), timer: null, inFlight: null },
  ];

  public constructor(private readonly dependencies: CommerceBackgroundWorkerDependencies) {}

  /** Starts ticking only when the server bootstrap has successfully opened its listener. */
  public start(): void {
    if (this.started) return;
    this.started = true;
    for (const poll of this.polls) this.schedule(poll);
  }

  /** Cancels future polls and waits for both active batches before shutdown. */
  public async onModuleDestroy(): Promise<void> {
    this.started = false;
    for (const poll of this.polls) {
      if (poll.timer !== null) clearTimeout(poll.timer);
      poll.timer = null;
    }
    await Promise.all(this.polls.map((poll) => poll.inFlight));
  }

  private schedule(poll: CommercePoll): void {
    poll.timer = setTimeout(() => {
      poll.timer = null;
      poll.inFlight = poll.run().finally(() => {
        poll.inFlight = null;
        if (this.started) this.schedule(poll);
      });
    }, COMMERCE_POLL_INTERVAL_MS);
    poll.timer.unref();
  }

  private async reconcile(): Promise<void> {
    const { clock, logger, reconciliation } = this.dependencies;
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
  }

  private async dispatch(): Promise<void> {
    const { clock, dispatcher, logger } = this.dependencies;
    try {
      await dispatcher.execute({ now: clock.now(), limit: COMMERCE_POLL_BATCH_LIMIT });
    } catch {
      logger.error('Commerce outbox dispatch batch did not complete.');
    }
  }
}
