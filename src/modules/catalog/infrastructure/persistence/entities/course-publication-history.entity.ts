import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';

import { Nullable } from '#shared/types/absence.types';

/** Immutable record of a Course pointer transition made by first publication. */
@Entity({ name: 'catalog_course_publication_history' })
export class CoursePublicationHistoryEntity {
  @PrimaryGeneratedColumn('uuid') public id!: string;
  @Column({ name: 'course_id', type: 'uuid' }) public courseId!: string;
  @Column({ name: 'published_revision_id', type: 'uuid' }) public publishedRevisionId!: string;
  @Column({ name: 'previous_published_revision_id', type: 'uuid', nullable: true })
  public previousPublishedRevisionId!: Nullable<string>;
  @Column({ name: 'transition_kind', type: 'varchar', length: 32, default: 'FIRST_PUBLICATION' })
  public transitionKind!: 'FIRST_PUBLICATION' | 'LATER_PUBLICATION' | 'ROLLBACK';
  @Column({ name: 'transition_reason', type: 'varchar', length: 5000, nullable: true })
  public transitionReason!: Nullable<string>;
  @Column({ name: 'rollback_source_revision_id', type: 'uuid', nullable: true })
  public rollbackSourceRevisionId!: Nullable<string>;
  @Column({ name: 'published_by_id', type: 'uuid' }) public publishedById!: string;
  @Column({ name: 'course_version', type: 'integer' }) public courseVersion!: number;
  @CreateDateColumn({ name: 'published_at', type: 'timestamptz' }) public publishedAt!: Date;
}
