import { Column, Entity, PrimaryColumn } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';

@Entity({ name: 'learning_learner_reviews' })
export class LearnerReviewEntity {
  @PrimaryColumn({ type: 'uuid' })
  public id!: string;

  @Column({ name: 'course_id', type: 'uuid' })
  public courseId!: string;

  @Column({ name: 'learner_id', type: 'uuid' })
  public learnerId!: string;

  @Column({ type: 'smallint' })
  public rating!: number;

  @Column({ type: 'text', nullable: true })
  public body!: Nullable<string>;

  @Column({
    name: 'created_at',
    type: 'timestamptz',
    precision: 3,
    default: () => 'statement_timestamp()',
  })
  public createdAt!: Date;

  @Column({
    name: 'updated_at',
    type: 'timestamptz',
    precision: 3,
    default: () => 'statement_timestamp()',
  })
  public updatedAt!: Date;
}
