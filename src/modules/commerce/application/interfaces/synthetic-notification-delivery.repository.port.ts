import type {
  RepoRecordDeliveryInput,
  RepoRecordDeliveryResult,
} from '../contracts/synthetic-notification-delivery.contracts';

/** Records a synthetic sink effect once within the caller's transaction. */
export interface SyntheticNotificationDeliveryRepositoryPort {
  recordOnce(input: RepoRecordDeliveryInput): Promise<RepoRecordDeliveryResult>;
}
