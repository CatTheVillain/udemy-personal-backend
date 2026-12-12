import { Column, Entity, PrimaryColumn } from 'typeorm';
import type { Nullable } from '#shared/types/absence.types';

@Entity({ name: 'learning_lesson_progress' })
export class LessonProgressEntity {
  @PrimaryColumn({ name: 'learner_id', type: 'uuid' })
  public learnerId!: string;

  @PrimaryColumn({ name: 'acquired_course_revision_id', type: 'uuid' })
  public acquiredCourseRevisionId!: string;

  @PrimaryColumn({ name: 'stable_lesson_id', type: 'uuid' })
  public stableLessonId!: string;

  @Column({ name: 'completed_at', type: 'timestamptz', precision: 3, nullable: true })
  public completedAt!: Nullable<Date>;

  @Column({
    name: 'created_at',
    type: 'timestamptz',
    precision: 3,
    default: () => 'clock_timestamp()',
  })
  public createdAt!: Date;

  @Column({
    name: 'updated_at',
    type: 'timestamptz',
    precision: 3,
    default: () => 'clock_timestamp()',
  })
  public updatedAt!: Date;
}
