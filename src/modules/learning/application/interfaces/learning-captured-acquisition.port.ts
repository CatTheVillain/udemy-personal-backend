import type {
  GrantCapturedAcquisitionInput,
  GrantCapturedAcquisitionResult,
} from '../contracts/captured-acquisition.contracts';

/** Grants or replays a captured acquisition inside the trusted caller's transaction. */
export interface LearningCapturedAcquisitionPort {
  grantCapturedAcquisition(
    input: GrantCapturedAcquisitionInput,
  ): Promise<GrantCapturedAcquisitionResult>;
}
