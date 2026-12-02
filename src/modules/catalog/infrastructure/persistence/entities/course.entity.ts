import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Nullable } from '#shared/types/absence.types';

@Entity({ name: 'catalog_courses' })
export class CourseEntity {
  @PrimaryGeneratedColumn('uuid') public id!: string;
  @Column({ name: 'owner_id', type: 'uuid' }) public ownerId!: string;
  @Column({ name: 'current_initial_candidate_id', type: 'uuid', nullable: true })
  public currentInitialCandidateId!: Nullable<string>;
  @Column({ name: 'current_published_revision_id', type: 'uuid', nullable: true })
  public currentPublishedRevisionId!: Nullable<string>;
  @Column({ name: 'course_version', type: 'integer', default: 0 }) public courseVersion!: number;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) public createdAt!: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' }) public updatedAt!: Date;
}
