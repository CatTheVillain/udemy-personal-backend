import type {
  MediaCatalogBindingBatchRequest,
  MediaCatalogBindingConstructResult,
} from '../../../media/application/contracts/media-catalog-binding.contracts';
import type {
  CatalogAttestedMediaBindingReadResult,
  CatalogMediaBindingCaptureAttempt,
  CatalogMediaBindingLockResult,
  CatalogMediaBindingObservationSet,
  CatalogMediaBindingReadResult,
  CatalogMediaBindingSealContext,
  ResolveCatalogMediaBindingInput,
  ResolveCatalogAttestedMediaBindingInput,
  SealCatalogMediaBindingInput,
  SealCatalogMediaBindingResult,
  SealCatalogSnapshotForAcquisitionInput,
} from '../contracts/catalog-media-binding.contracts';

export interface CatalogMediaBindingSnapshotPort {
  lockDescribeForSeal(
    input: SealCatalogSnapshotForAcquisitionInput,
  ): Promise<CatalogMediaBindingLockResult>;
}

export interface CatalogMediaBindingSealPort {
  seal(input: SealCatalogMediaBindingInput): Promise<SealCatalogMediaBindingResult>;
}

/** Resolves one immutable key within the current caller transaction. */
export interface CatalogMediaBindingReadPort {
  resolve(input: ResolveCatalogMediaBindingInput): Promise<CatalogMediaBindingReadResult>;
}

/** Private sealed projection for a previously authorized Learning selection. */
export interface CatalogAttestedMediaReadPort {
  resolveAttestedExact(
    input: ResolveCatalogAttestedMediaBindingInput,
  ): Promise<CatalogAttestedMediaBindingReadResult>;
}

/**
 * Runs before any foreign acquisition effects in the caller transaction.
 * Map NOT_READY and UNAVAILABLE only in the caller's catch, after rollback.
 * READ COMMITTED observes a committed winner after a lock wait. If a stale
 * snapshot raises LOCK_FAILURE, retry the whole caller transaction with fresh scope.
 */
export interface CatalogMediaBindingCapturePort {
  sealForAcquisition(
    input: SealCatalogSnapshotForAcquisitionInput,
  ): Promise<CatalogMediaBindingCaptureAttempt>;
}

export interface CreateCatalogMediaBindingLockedRevisionBridgeInput {
  readonly courseRevisionId: string;
}

export type CreateCatalogMediaBindingLockedRevisionBridgeResult =
  MediaCatalogBindingConstructResult;

export interface CatalogMediaBindingLockedRevisionBridgePort {
  createForLockedRevision(
    input: CreateCatalogMediaBindingLockedRevisionBridgeInput,
  ): Promise<CreateCatalogMediaBindingLockedRevisionBridgeResult>;
}

export interface CatalogMediaBindingObservationMapper {
  mapRequest(context: CatalogMediaBindingSealContext): MediaCatalogBindingBatchRequest;
  mapObservations(
    context: CatalogMediaBindingSealContext,
    observations: unknown,
  ): CatalogMediaBindingObservationSet;
}
