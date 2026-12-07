import type { SyntheticNotificationDelivery } from '../../domain/synthetic-notification-delivery.types';

export interface RepoRecordDeliveryInput {
  readonly delivery: SyntheticNotificationDelivery;
}
export interface RepoRecordDeliveryResultRecorded {
  readonly kind: 'RECORDED';
}
export interface RepoRecordDeliveryResultDuplicate {
  readonly kind: 'DUPLICATE';
}
export type RepoRecordDeliveryResult =
  RepoRecordDeliveryResultRecorded | RepoRecordDeliveryResultDuplicate;
