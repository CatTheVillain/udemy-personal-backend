import { Column, Entity, PrimaryColumn } from 'typeorm';
import type { Nullable } from '#shared/types/absence.types';
import type { EnrollmentStatus } from '../../../domain/learning.types';

@Entity({ name: 'learning_enrollments' })
export class EnrollmentEntity {
  @PrimaryColumn({ name: 'enrollment_id', type: 'uuid' })
  public enrollmentId!: string;

  @Column({ name: 'acquisition_id', type: 'uuid' })
  public acquisitionId!: string;

  @Column({ name: 'learner_id', type: 'uuid' })
  public learnerId!: string;

  @Column({ name: 'course_id', type: 'uuid' })
  public courseId!: string;

  @Column({ name: 'acquired_course_revision_id', type: 'uuid' })
  public acquiredCourseRevisionId!: string;

  @Column({ name: 'captured_order_id', type: 'uuid', nullable: true })
  public capturedOrderId!: Nullable<string>;

  @Column({ name: 'captured_attempt_reservation_id', type: 'uuid', nullable: true })
  public capturedAttemptReservationId!: Nullable<string>;

  @Column({ name: 'captured_at', type: 'timestamptz', precision: 3, nullable: true })
  public capturedAt!: Nullable<Date>;

  @Column({ name: 'direct_free_origin_key', type: 'uuid', nullable: true })
  public directFreeOriginKey!: Nullable<string>;

  @Column({ type: 'varchar', length: 7 })
  public status!: EnrollmentStatus;

  @Column({ name: 'revocation_source_order_id', type: 'uuid', nullable: true })
  public revocationSourceOrderId!: Nullable<string>;

  @Column({ name: 'revocation_source_event_id', type: 'uuid', nullable: true })
  public revocationSourceEventId!: Nullable<string>;

  @Column({ name: 'revoked_at', type: 'timestamptz', precision: 3, nullable: true })
  public revokedAt!: Nullable<Date>;

  @Column({ name: 'archived_at', type: 'timestamptz', precision: 3, nullable: true })
  public archivedAt!: Nullable<Date>;

  @Column({ name: 'organization_version', type: 'bigint', default: 0 })
  public organizationVersion!: string;

  @Column({
    name: 'updated_at',
    type: 'timestamptz',
    precision: 3,
    default: () => 'clock_timestamp()',
  })
  public updatedAt!: Date;
}
