import type {
  DispatchCommerceOutboxInput,
  DispatchCommerceOutboxResult,
} from '../../application/contracts/dispatch-commerce-outbox.contracts';
import type {
  ReconcileExpiredReservationsPageInput,
  ReconcileExpiredReservationsPageResult,
} from '../../application/contracts/reconcile-expired-reservations.contracts';
import { CommerceBackgroundWorker } from './commerce-background-worker';

const emptyPage: ReconcileExpiredReservationsPageResult = {
  result: { examined: 0, expired: 0, skippedNotEligible: 0, failures: 0 },
  next: null,
};
const emptyBatch: DispatchCommerceOutboxResult = {
  claimedCount: 0,
  deliveredCount: 0,
  retryScheduledCount: 0,
  terminalFailureCount: 0,
};

describe('CommerceBackgroundWorker', () => {
  const reconcilePage = jest.fn<
    Promise<ReconcileExpiredReservationsPageResult>,
    [ReconcileExpiredReservationsPageInput]
  >();
  const dispatch = jest.fn<Promise<DispatchCommerceOutboxResult>, [DispatchCommerceOutboxInput]>();
  const logError = jest.fn<void, [string]>();
  let worker: CommerceBackgroundWorker;

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-13T00:00:00.000Z') });
    reconcilePage.mockReset().mockResolvedValue(emptyPage);
    dispatch.mockReset().mockResolvedValue(emptyBatch);
    logError.mockReset();
    worker = new CommerceBackgroundWorker({
      reconciliation: { reconcilePage },
      dispatcher: { execute: dispatch },
      clock: { now: () => new Date().toISOString() },
      logger: { error: logError },
    });
  });

  afterEach(async () => {
    await worker.onModuleDestroy();
    jest.useRealTimers();
  });

  it('runs only after start, preserves one in-flight tick and resumes bounded cursor pages', async () => {
    const first = holdPage();
    const cursor = {
      expiresAt: '2026-12-12T23:00:00.000Z',
      reservationId: '6fc79ba3-72ca-42ee-bd24-ab2f193ad1e6',
    };
    reconcilePage.mockReturnValueOnce(first.result).mockRejectedValueOnce(new Error('private'));

    await jest.advanceTimersByTimeAsync(1_000);
    expect(reconcilePage).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();

    worker.start();
    worker.start();
    await jest.advanceTimersByTimeAsync(5_000);
    try {
      expect(reconcilePage).toHaveBeenCalledTimes(1);
      expect(reconcilePage).toHaveBeenLastCalledWith({
        limit: 20,
        selectionNow: '2026-12-13T00:00:02.000Z',
      });
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      first.finish({ ...emptyPage, next: cursor });
    }

    await jest.advanceTimersByTimeAsync(0);
    expect(dispatch).toHaveBeenLastCalledWith({ limit: 20, now: '2026-12-13T00:00:06.000Z' });

    await jest.advanceTimersByTimeAsync(1_000);
    expect(reconcilePage).toHaveBeenLastCalledWith({
      limit: 20,
      selectionNow: '2026-12-13T00:00:07.000Z',
      after: cursor,
    });
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(logError.mock.calls).toEqual([
      ['Commerce expiry reconciliation batch did not complete.'],
    ]);

    await jest.advanceTimersByTimeAsync(2_000);
    expect(reconcilePage).toHaveBeenNthCalledWith(3, {
      limit: 20,
      selectionNow: '2026-12-13T00:00:08.000Z',
      after: cursor,
    });
    expect(reconcilePage).toHaveBeenNthCalledWith(4, {
      limit: 20,
      selectionNow: '2026-12-13T00:00:09.000Z',
    });
    expect(dispatch).toHaveBeenCalledTimes(4);
  });

  it('drains the active phase and starts no work after shutdown', async () => {
    const page = holdPage();
    reconcilePage.mockReturnValueOnce(page.result);
    worker.start();
    await jest.advanceTimersByTimeAsync(1_000);

    let stopped = false;
    const shutdown = worker.onModuleDestroy().then(() => {
      stopped = true;
    });
    await jest.advanceTimersByTimeAsync(2_000);
    try {
      expect(stopped).toBe(false);
      expect(reconcilePage).toHaveBeenCalledTimes(1);
    } finally {
      page.finish(emptyPage);
    }

    await shutdown;
    expect(stopped).toBe(true);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(reconcilePage).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
  });
});

interface HeldPage {
  readonly result: Promise<ReconcileExpiredReservationsPageResult>;
  finish(page: ReconcileExpiredReservationsPageResult): void;
}

function holdPage(): HeldPage {
  let finish: (page: ReconcileExpiredReservationsPageResult) => void = () => {
    throw new Error('Held page was not initialized.');
  };
  const result = new Promise<ReconcileExpiredReservationsPageResult>((resolve) => {
    finish = resolve;
  });
  return { result, finish };
}
