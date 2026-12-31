import type {
  FindActorEnrollmentTargetHintInput,
  FindEnrollmentByAcquisitionIdInput,
  FindEnrollmentByAcquisitionIdResult,
  InsertActiveEnrollmentIfAbsentInput,
  InsertActiveEnrollmentIfAbsentResult,
  LockedActorEnrollment,
  LockActorEnrollmentForMediaInput,
  LockActorEnrollmentForMediaResult,
  LockEnrollmentByAcquisitionIdInput,
  LockEnrollmentByAcquisitionIdResult,
} from '../contracts/enrollment.contracts';
import type { Nullable } from '#shared/types/absence.types';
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
  lockActorEnrollmentForList(
    input: FindActorEnrollmentTargetHintInput,
  ): Promise<Nullable<LockedActorEnrollment>>;
  listOwned(input: ListMyLearningInput): Promise<ActorEnrollmentPage>;
  setOrganization(input: SetEnrollmentOrganizationInput): Promise<SetEnrollmentOrganizationResult>;
  revokeLocked(input: RevokeAcquisitionAccessInput): Promise<void>;
}
