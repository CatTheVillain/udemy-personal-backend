import type { EntityManager } from 'typeorm';

import type {
  CatalogMediaBindingCaptureAttempt,
  CatalogMediaBindingRollbackAttempt,
  SealCatalogSnapshotForAcquisitionInput,
} from '../../src/modules/catalog/application/contracts/catalog-media-binding.contracts';
import * as catalogRollback from '../../src/modules/catalog/application/services/catalog-media-binding-rollback';
import { TypeOrmCatalogMediaBindingFactory } from '../../src/modules/catalog/infrastructure/persistence/typeorm-catalog-media-binding.factory';
import type {
  CommerceCaptureTransactionWork,
  CommerceTransactionScope,
  CommerceTransactionWork,
} from '../../src/modules/commerce/application/interfaces/commerce-transaction.port';
import { TypeOrmCommerceTransactionAdapter } from '../../src/modules/commerce/infrastructure/persistence/typeorm-commerce-transaction.adapter';
import { TypeOrmCommerceTransactionScopeFactory } from '../../src/modules/commerce/infrastructure/persistence/typeorm-commerce-transaction-scope.factory';
import type {
  GrantCapturedAcquisitionInput,
  GrantCapturedAcquisitionResult,
} from '../../src/modules/learning/application/contracts/captured-acquisition.contracts';
import { LearningCapturedAcquisitionScopeFactory } from '../../src/modules/learning/infrastructure/persistence/learning-captured-acquisition-scope.factory';

interface SealCall {
  readonly manager: EntityManager;
  readonly input: SealCatalogSnapshotForAcquisitionInput;
}
interface SealObservation extends SealCall {
  readonly result: CatalogMediaBindingCaptureAttempt;
}
interface GrantObservation {
  readonly manager: EntityManager;
  readonly input: GrantCapturedAcquisitionInput;
  readonly result: GrantCapturedAcquisitionResult;
}
interface RollbackObservation {
  readonly error: unknown;
  readonly active: boolean | undefined;
}
interface CaptureTraceHooks {
  readonly beforeHistoricalLock?: (manager: EntityManager) => Promise<void>;
  readonly beforeSeal?: (call: SealCall) => Promise<void> | void;
  readonly afterSeal?: (observation: SealObservation) => Promise<void> | void;
  readonly beforeGrant?: (manager: EntityManager) => Promise<void> | void;
  readonly afterGrant?: (observation: GrantObservation) => void;
  readonly afterScope?: (scope: CommerceTransactionScope) => void;
}
interface CaptureTrace {
  readonly managers: EntityManager[];
  readonly bindingManagers: EntityManager[];
  readonly learningManagers: EntityManager[];
  readonly seals: SealObservation[];
  readonly sealInputs: SealCall[];
  readonly grants: GrantObservation[];
  readonly historicalLocks: EntityManager[];
  readonly rejected: unknown[];
  readonly mapped: RollbackObservation[];
  readonly scopeCalls: jest.SpyInstance;
}

export function traceCapture(hooks: CaptureTraceHooks = {}): CaptureTrace {
  const managers: EntityManager[] = [];
  const bindingManagers: EntityManager[] = [];
  const learningManagers: EntityManager[] = [];
  const seals: SealObservation[] = [];
  const sealInputs: SealCall[] = [];
  const grants: GrantObservation[] = [];
  const historicalLocks: EntityManager[] = [];
  const rejected: unknown[] = [];
  const mapped: RollbackObservation[] = [];
  const originalScope = TypeOrmCommerceTransactionScopeFactory.withManager;
  const scopeCalls = jest
    .spyOn(TypeOrmCommerceTransactionScopeFactory, 'withManager')
    .mockImplementation((manager) => {
      managers.push(manager);
      const scope = originalScope(manager);
      const historical = scope.historicalOrderSnapshots.lockImmutableOrderSnapshots.bind(
        scope.historicalOrderSnapshots,
      );
      jest
        .spyOn(scope.historicalOrderSnapshots, 'lockImmutableOrderSnapshots')
        .mockImplementation(async (input) => {
          await hooks.beforeHistoricalLock?.(manager);
          const result = await historical(input);
          historicalLocks.push(manager);
          return result;
        });
      const grant = scope.learningGrants.grantCapturedAcquisition.bind(scope.learningGrants);
      jest
        .spyOn(scope.learningGrants, 'grantCapturedAcquisition')
        .mockImplementation(async (input) => {
          await hooks.beforeGrant?.(manager);
          const result = await grant(input);
          const observation = { manager, input, result };
          grants.push(observation);
          hooks.afterGrant?.(observation);
          return result;
        });
      hooks.afterScope?.(scope);
      return scope;
    });

  const originalBinding = TypeOrmCatalogMediaBindingFactory.withManager;
  jest.spyOn(TypeOrmCatalogMediaBindingFactory, 'withManager').mockImplementation((manager) => {
    bindingManagers.push(manager);
    const binding = originalBinding(manager);
    const seal = binding.sealService.sealForAcquisition.bind(binding.sealService);
    jest.spyOn(binding.sealService, 'sealForAcquisition').mockImplementation(async (input) => {
      expect(manager.queryRunner?.isTransactionActive).toBe(true);
      const call = { input, manager };
      sealInputs.push(call);
      await hooks.beforeSeal?.(call);
      const result = await seal(input);
      const observation = { ...call, result };
      seals.push(observation);
      await hooks.afterSeal?.(observation);
      return result;
    });
    return binding;
  });

  const originalLearning = LearningCapturedAcquisitionScopeFactory.withManager;
  jest.spyOn(LearningCapturedAcquisitionScopeFactory, 'withManager').mockImplementation((input) => {
    expect(input.manager.queryRunner?.isTransactionActive).toBe(true);
    learningManagers.push(input.manager);
    return originalLearning(input);
  });

  const originalRun = TypeOrmCommerceTransactionAdapter.prototype.run;
  jest.spyOn(TypeOrmCommerceTransactionAdapter.prototype, 'run').mockImplementation(async function <
    Result,
  >(
    this: TypeOrmCommerceTransactionAdapter,
    work: CommerceTransactionWork<Result> | CommerceCaptureTransactionWork<Result>,
  ): Promise<Result> {
    try {
      const run = originalRun<Result>;
      return await run.call(this, work);
    } catch (error: unknown) {
      rejected.push(error);
      throw error;
    }
  });

  const originalMap = catalogRollback.mapCatalogMediaBindingRollback;
  jest
    .spyOn(catalogRollback, 'mapCatalogMediaBindingRollback')
    .mockImplementation((error): CatalogMediaBindingRollbackAttempt => {
      mapped.push({ error, active: managers.at(-1)?.queryRunner?.isTransactionActive });
      expect(rejected.at(-1)).toBe(error);
      return originalMap(error);
    });

  return {
    managers,
    bindingManagers,
    learningManagers,
    seals,
    sealInputs,
    grants,
    historicalLocks,
    rejected,
    mapped,
    scopeCalls,
  };
}

export type CaptureFaultStage =
  | 'ledger movement'
  | 'reservation transition'
  | 'settlement attempt transition'
  | 'order transition'
  | 'receipt completion'
  | 'outbox insertion';

export function faultAfterEffect(
  scope: CommerceTransactionScope,
  stage: CaptureFaultStage,
  fail: () => never,
): void {
  switch (stage) {
    case 'ledger movement': {
      const write = scope.fundingAccounts.moveHeldToCaptured.bind(scope.fundingAccounts);
      jest
        .spyOn(scope.fundingAccounts, 'moveHeldToCaptured')
        .mockImplementation(after(write, 'MOVED', fail));
      break;
    }
    case 'reservation transition': {
      const write = scope.attemptReservations.transition.bind(scope.attemptReservations);
      jest
        .spyOn(scope.attemptReservations, 'transition')
        .mockImplementation(after(write, 'TRANSITIONED', fail));
      break;
    }
    case 'settlement attempt transition': {
      const write = scope.settlementAttempts.transition.bind(scope.settlementAttempts);
      jest
        .spyOn(scope.settlementAttempts, 'transition')
        .mockImplementation(after(write, 'TRANSITIONED', fail));
      break;
    }
    case 'order transition': {
      const write = scope.orders.transition.bind(scope.orders);
      jest.spyOn(scope.orders, 'transition').mockImplementation(after(write, 'TRANSITIONED', fail));
      break;
    }
    case 'receipt completion': {
      const write = scope.receipts.complete.bind(scope.receipts);
      jest.spyOn(scope.receipts, 'complete').mockImplementation(after(write, 'COMPLETED', fail));
      break;
    }
    case 'outbox insertion': {
      const write = scope.outbox.insert.bind(scope.outbox);
      jest.spyOn(scope.outbox, 'insert').mockImplementation(after(write, 'INSERTED', fail));
      break;
    }
  }
}

interface EffectResult {
  readonly kind: string;
}

function after<Input, Output extends EffectResult>(
  real: (input: Input) => Promise<Output>,
  expectedKind: string,
  fail: () => never,
): (input: Input) => Promise<Output> {
  return async (input) => {
    expect((await real(input)).kind).toBe(expectedKind);
    fail();
  };
}
