import type {
  FindEnrollmentByAcquisitionIdInput,
  FindEnrollmentByAcquisitionIdResult,
  InsertActiveEnrollmentIfAbsentInput,
  InsertActiveEnrollmentIfAbsentResult,
  LockActorEnrollmentForMediaInput,
  LockActorEnrollmentForMediaResult,
  LockEnrollmentByAcquisitionIdInput,
  LockEnrollmentByAcquisitionIdResult,
} from '../contracts/enrollment.contracts';
import type { ActorEnrollmentPage, ListMyLearningInput } from '../contracts/my-learning.contracts';
import type { RevokeAcquisitionAccessInput } from '../contracts/revoke-acquisition.contracts';
import type {
  SetEnrollmentOrganizationInput,
  SetEnrollmentOrganizationResult,
} from '../contracts/learning-organization.contracts';

/** Narrow Enrollment persistence operations supplied by a Learning transaction. */
export interface EnrollmentRepository {
  findByAcquisitionId(
    input: FindEnrollmentByAcquisitionIdInput,
  ): Promise<FindEnrollmentByAcquisitionIdResult>;
  lockByAcquisitionId(
    input: LockEnrollmentByAcquisitionIdInput,
  ): Promise<LockEnrollmentByAcquisitionIdResult>;
  insertActiveIfAbsent(
    input: InsertActiveEnrollmentIfAbsentInput,
  ): Promise<InsertActiveEnrollmentIfAbsentResult>;
  lockActorEnrollmentForMedia(
    input: LockActorEnrollmentForMediaInput,
  ): Promise<LockActorEnrollmentForMediaResult>;
  listOwned(input: ListMyLearningInput): Promise<ActorEnrollmentPage>;
  setOrganization(input: SetEnrollmentOrganizationInput): Promise<SetEnrollmentOrganizationResult>;
  revokeLocked(input: RevokeAcquisitionAccessInput): Promise<void>;
}
