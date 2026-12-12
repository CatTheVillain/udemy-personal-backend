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

  it('runs only after start, preserves one in-flight reconciliation and resumes bounded cursor pages', async () => {
    const first = holdResult<ReconcileExpiredReservationsPageResult>();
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
      expect(dispatch).toHaveBeenCalledTimes(5);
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
    expect(dispatch).toHaveBeenCalledTimes(6);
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
    expect(dispatch).toHaveBeenCalledTimes(8);
  });

  it('continues dispatching while one reconciliation page remains pending', async () => {
    const page = holdResult<ReconcileExpiredReservationsPageResult>();
    reconcilePage.mockReturnValueOnce(page.result);

    worker.start();
    try {
      await jest.advanceTimersByTimeAsync(3_000);
      expect(reconcilePage).toHaveBeenCalledTimes(1);
      expect(dispatch).toHaveBeenCalledTimes(3);
      expect(dispatch).toHaveBeenLastCalledWith({
        limit: 20,
        now: '2026-12-13T00:00:03.000Z',
      });
    } finally {
      page.finish(emptyPage);
    }
  });

  it('drains both active phases and starts no work after shutdown', async () => {
    const page = holdResult<ReconcileExpiredReservationsPageResult>();
    const batch = holdResult<DispatchCommerceOutboxResult>();
    reconcilePage.mockReturnValueOnce(page.result);
    dispatch.mockReturnValueOnce(batch.result);
    worker.start();
    let stopped = false;
    try {
      await jest.advanceTimersByTimeAsync(3_000);
      expect(reconcilePage).toHaveBeenCalledTimes(1);
      expect(dispatch).toHaveBeenCalledTimes(1);

      const shutdown = worker.onModuleDestroy().then(() => {
        stopped = true;
      });
      page.finish(emptyPage);
      await jest.advanceTimersByTimeAsync(2_000);
      expect(stopped).toBe(false);
      expect(reconcilePage).toHaveBeenCalledTimes(1);
      expect(dispatch).toHaveBeenCalledTimes(1);

      batch.finish(emptyBatch);
      await shutdown;
    } finally {
      page.finish(emptyPage);
      batch.finish(emptyBatch);
    }

    expect(stopped).toBe(true);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(reconcilePage).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});

interface HeldResult<Result> {
  readonly result: Promise<Result>;
  finish(value: Result): void;
}

function holdResult<Result>(): HeldResult<Result> {
  let finish: (value: Result) => void = () => {
    throw new Error('Held result was not initialized.');
  };
  const result = new Promise<Result>((resolve) => {
    finish = resolve;
  });
  return { result, finish };
}
