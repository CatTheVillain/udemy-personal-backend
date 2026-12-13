import {
  CATALOG_MEDIA_BINDING_PREPARATION_DUE_LIMIT,
  type CatalogMediaBindingPreparationDiscoveryHint,
  type CatalogMediaBindingPreparationHint,
} from '../../application/contracts/catalog-media-binding-preparation.contracts';
import type { CatalogMediaBindingPreparationPort } from '../../application/interfaces/catalog-media-binding-preparation.ports';
import { CatalogMediaBindingPreparationWorker } from './catalog-media-binding-preparation-worker';

const first: CatalogMediaBindingPreparationHint = {
  catalogSnapshotId: 'E1',
  courseId: 'C1',
  publicationHistoryId: 'H1',
  state: 'PENDING',
  attempts: 0,
  dueAt: '2026-12-13 00:00:00.000001+00',
};
const second: CatalogMediaBindingPreparationHint = {
  catalogSnapshotId: 'E2',
  courseId: 'C2',
  publicationHistoryId: 'H2',
  state: 'PENDING',
  attempts: 0,
  dueAt: '2026-12-13 00:00:00.000002+00',
};
const firstHistory: CatalogMediaBindingPreparationDiscoveryHint = {
  catalogSnapshotId: first.catalogSnapshotId,
  courseId: first.courseId,
  publicationHistoryId: first.publicationHistoryId,
  publishedAt: '2026-12-13 00:00:00.000001+00',
};
const secondHistory: CatalogMediaBindingPreparationDiscoveryHint = {
  catalogSnapshotId: second.catalogSnapshotId,
  courseId: second.courseId,
  publicationHistoryId: second.publicationHistoryId,
  publishedAt: '2026-12-13 00:00:00.000002+00',
};
const discoveryUpper = {
  publicationHistoryId: secondHistory.publicationHistoryId,
  publishedAt: secondHistory.publishedAt,
};
const dueUpper = { dueAt: second.dueAt, catalogSnapshotId: second.catalogSnapshotId };

describe('CatalogMediaBindingPreparationWorker', () => {
  let preparation: jest.Mocked<CatalogMediaBindingPreparationPort>;
  let logError: jest.Mock<void, [string]>;
  let worker: CatalogMediaBindingPreparationWorker;

  beforeEach(() => {
    jest.useFakeTimers();
    preparation = {
      findDiscoveryUpperBound: jest.fn().mockResolvedValue(discoveryUpper),
      scanUnreceipted: jest.fn().mockResolvedValue({ hints: [], next: null }),
      materialize: jest.fn().mockResolvedValue(undefined),
      findDueUpperBound: jest.fn().mockResolvedValue(dueUpper),
      findDue: jest.fn().mockResolvedValue([]),
      attempt: jest.fn().mockResolvedValue({ kind: 'COMPLETE' }),
      recordFailure: jest.fn().mockResolvedValue(undefined),
    };
    logError = jest.fn();
    worker = new CatalogMediaBindingPreparationWorker({
      preparation,
      logger: { error: logError },
    });
  });

  afterEach(async () => {
    await worker.onModuleDestroy();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('starts only on request, unrefs its timer and drains a single in-flight operation', async () => {
    const held = holdMaterialization();
    preparation.scanUnreceipted.mockResolvedValue({
      hints: [firstHistory, secondHistory],
      next: null,
    });
    preparation.materialize.mockReturnValueOnce(held.result);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(preparation.scanUnreceipted).not.toHaveBeenCalled();

    const schedule = jest.spyOn(global, 'setTimeout');
    worker.start();
    worker.start();
    const timer: unknown = schedule.mock.results[0]?.value;
    expect(timer).toEqual(expect.objectContaining({ hasRef: expect.any(Function) }));
    if (
      typeof timer !== 'object' ||
      timer === null ||
      !('hasRef' in timer) ||
      typeof timer.hasRef !== 'function'
    )
      throw new Error('Expected a ref-counted test timer.');
    expect(timer?.hasRef()).toBe(false);
    expect(schedule).toHaveBeenCalledTimes(1);

    let stopped = false;
    try {
      await jest.advanceTimersByTimeAsync(5_000);
      expect(preparation.scanUnreceipted).toHaveBeenCalledTimes(1);
      expect(preparation.materialize).toHaveBeenCalledTimes(1);
      const closing = worker.onModuleDestroy().then(() => {
        stopped = true;
      });
      await jest.advanceTimersByTimeAsync(2_000);
      expect(stopped).toBe(false);
      held.release();
      await closing;
    } finally {
      held.release();
    }
    expect(stopped).toBe(true);
    worker.start();
    await jest.advanceTimersByTimeAsync(5_000);
    expect(preparation.scanUnreceipted).toHaveBeenCalledTimes(1);
    expect(preparation.materialize).toHaveBeenCalledTimes(1);
    expect(preparation.findDue).not.toHaveBeenCalled();
  });

  it('continues past a failed insert and stale hint, then wraps after short pages', async () => {
    preparation.scanUnreceipted.mockResolvedValueOnce({
      hints: [firstHistory, secondHistory],
      next: null,
    });
    preparation.materialize.mockRejectedValueOnce(new Error('private SQL'));
    preparation.findDue.mockResolvedValueOnce([first, second]).mockResolvedValueOnce([]);
    preparation.attempt.mockResolvedValueOnce({ kind: 'SKIPPED' });
    preparation.attempt.mockResolvedValueOnce({
      kind: 'FAILED',
      observed: second,
      outcome: 'NOT_READY',
    });
    preparation.recordFailure.mockRejectedValueOnce(new Error('private SQL'));

    worker.start();
    await jest.advanceTimersByTimeAsync(3_000);
    expect(preparation.materialize.mock.calls).toEqual([[firstHistory], [secondHistory]]);
    expect(preparation.attempt.mock.calls).toEqual([[first], [second]]);
    expect(preparation.recordFailure).toHaveBeenCalledWith({
      observed: second,
      outcome: 'NOT_READY',
    });
    expect(preparation.scanUnreceipted.mock.calls).toEqual(
      Array.from({ length: 3 }, () => [null, discoveryUpper]),
    );
    expect(preparation.findDue.mock.calls).toEqual(
      Array.from({ length: 3 }, () => [null, dueUpper]),
    );
    expect(preparation.findDiscoveryUpperBound).toHaveBeenCalledTimes(3);
    expect(preparation.findDueUpperBound).toHaveBeenCalledTimes(3);
    expect(logError.mock.calls).toEqual([
      ['Catalog Media preparation receipt materialization failed.'],
      ['Catalog Media preparation attempt or retry bookkeeping failed.'],
    ]);
  });

  it('advances discovery through a window with no eligible hints and wraps at exhaustion', async () => {
    const next = {
      publicationHistoryId: firstHistory.publicationHistoryId,
      publishedAt: firstHistory.publishedAt,
    };
    preparation.scanUnreceipted
      .mockResolvedValueOnce({ hints: [], next })
      .mockResolvedValueOnce({ hints: [secondHistory], next: null });

    worker.start();
    await jest.advanceTimersByTimeAsync(3_000);
    expect(preparation.scanUnreceipted.mock.calls).toEqual([
      [null, discoveryUpper],
      [next, discoveryUpper],
      [null, discoveryUpper],
    ]);
    expect(preparation.findDiscoveryUpperBound).toHaveBeenCalledTimes(2);
    expect(preparation.materialize.mock.calls).toEqual([[secondHistory]]);
  });

  it('keeps the continuation across a due read failure and reads due when discovery fails', async () => {
    preparation.scanUnreceipted.mockRejectedValueOnce(new Error('private discovery'));
    const fullPage = Array.from(
      { length: CATALOG_MEDIA_BINDING_PREPARATION_DUE_LIMIT - 1 },
      (_, index) => ({ ...first, catalogSnapshotId: String(index).padStart(2, '0') }),
    );
    fullPage.push(first);
    preparation.findDue
      .mockResolvedValueOnce(fullPage)
      .mockRejectedValueOnce(new Error('private selection'));

    worker.start();
    await jest.advanceTimersByTimeAsync(3_000);
    expect(preparation.attempt).toHaveBeenCalledTimes(CATALOG_MEDIA_BINDING_PREPARATION_DUE_LIMIT);
    const cursor = { dueAt: first.dueAt, catalogSnapshotId: first.catalogSnapshotId };
    expect(preparation.findDue.mock.calls).toEqual([
      [null, dueUpper],
      [cursor, dueUpper],
      [cursor, dueUpper],
    ]);
    expect(preparation.findDueUpperBound).toHaveBeenCalledTimes(1);
    expect(logError.mock.calls).toEqual([
      ['Catalog Media preparation discovery failed.'],
      ['Catalog Media preparation due selection failed.'],
    ]);
  });
});

interface HeldMaterialization {
  readonly result: Promise<void>;
  release(): void;
}

function holdMaterialization(): HeldMaterialization {
  let release = (): void => {
    throw new Error('Held materialization was not initialized.');
  };
  const result = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { result, release };
}
