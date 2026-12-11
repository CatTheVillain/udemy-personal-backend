import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';
import { Nullable } from '#shared/types/absence.types';
import type { MediaContentKind } from '../../../../media/application/contracts/media-source.contracts';

@Entity({ name: 'catalog_course_revision_lessons' })
export class CourseRevisionLessonEntity {
  @PrimaryGeneratedColumn('uuid') public id!: string;
  @Column({ name: 'course_revision_id', type: 'uuid' }) public courseRevisionId!: string;
  @Column({ name: 'stable_lesson_id', type: 'uuid' }) public stableLessonId!: string;
  @Column({ type: 'varchar', length: 200 }) public title!: string;
  @Column({ name: 'lesson_order', type: 'integer' }) public order!: number;
  @Column({ name: 'content_provenance_id', type: 'varchar', length: 512, nullable: true })
  public contentProvenanceId!: Nullable<string>;
  @Column({ name: 'media_source_kind', type: 'varchar', length: 5, nullable: true })
  public mediaSourceKind!: Nullable<MediaContentKind>;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) public createdAt!: Date;
}
