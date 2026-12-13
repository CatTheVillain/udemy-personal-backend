import { Column, Entity, PrimaryColumn } from 'typeorm';
import type { DirectFreeAcquisitionOutcome } from '../../../application/contracts/direct-free-acquisition.contracts';

@Entity({ name: 'learning_direct_free_acquisition_requests' })
export class DirectFreeAcquisitionRequestEntity {
  @PrimaryColumn({ name: 'learner_id', type: 'uuid' })
  public learnerId!: string;

  @PrimaryColumn({ name: 'idempotency_key', type: 'uuid' })
  public idempotencyKey!: string;

  @Column({ name: 'course_id', type: 'uuid' })
  public courseId!: string;

  @Column({ name: 'acquired_course_revision_id', type: 'uuid' })
  public acquiredCourseRevisionId!: string;

  @Column({ name: 'enrollment_id', type: 'uuid' })
  public enrollmentId!: string;

  @Column({ type: 'varchar', length: 16 })
  public outcome!: DirectFreeAcquisitionOutcome;

  @Column({
    name: 'created_at',
    type: 'timestamptz',
    precision: 3,
    default: () => 'clock_timestamp()',
  })
  public createdAt!: Date;
}
