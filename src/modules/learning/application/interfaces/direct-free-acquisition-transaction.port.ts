import type { Nullable } from '#shared/types/absence.types';
import type { CatalogDirectFreeOfferPort } from '../../../catalog/application/interfaces/catalog-direct-free-offer.port';
import type { CatalogMediaBindingCapturePort } from '../../../catalog/application/interfaces/catalog-media-binding.ports';
import type {
  AcquireDirectFreeCourseResult,
  CreateDirectFreeEnrollmentInput,
  DirectFreeEdition,
  DirectFreeEnrollmentLookup,
  DirectFreeEnrollmentTarget,
  DirectFreeRequestKey,
  DirectFreeTerminalRequest,
} from '../contracts/direct-free-acquisition.contracts';

export interface DirectFreeAcquisitionRequestRepository {
  lockKey(key: DirectFreeRequestKey): Promise<void>;
  findTerminal(key: DirectFreeRequestKey): Promise<Nullable<DirectFreeTerminalRequest>>;
  insertTerminal(terminal: DirectFreeTerminalRequest): Promise<void>;
}

export interface DirectFreeEnrollmentRepository {
  lockTarget(lookup: DirectFreeEnrollmentLookup): Promise<Nullable<DirectFreeEnrollmentTarget>>;
  lockActiveForEdition(edition: DirectFreeEdition): Promise<Nullable<DirectFreeEnrollmentTarget>>;
  createActive(input: CreateDirectFreeEnrollmentInput): Promise<DirectFreeEnrollmentTarget>;
}

export interface DirectFreeAcquisitionTransactionScope {
  readonly requests: DirectFreeAcquisitionRequestRepository;
  readonly enrollments: DirectFreeEnrollmentRepository;
  readonly directFreeOffer: CatalogDirectFreeOfferPort;
  readonly catalogMediaBinding: CatalogMediaBindingCapturePort;
}

export type DirectFreeAcquisitionWork = (
  scope: DirectFreeAcquisitionTransactionScope,
) => Promise<AcquireDirectFreeCourseResult>;

export interface DirectFreeAcquisitionTransactionPort {
  run(work: DirectFreeAcquisitionWork): Promise<AcquireDirectFreeCourseResult>;
}
