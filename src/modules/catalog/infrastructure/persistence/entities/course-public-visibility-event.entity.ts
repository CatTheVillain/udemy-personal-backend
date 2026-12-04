import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';

import {
  CatalogListingReason,
  CatalogListingState,
  CatalogRestrictionReason,
  CatalogRestrictionScope,
  CatalogVisibilityAction,
} from '../../../domain/catalog.types';
import { Nullable } from '#shared/types/absence.types';

@Entity({ name: 'catalog_course_public_visibility_events' })
export class CoursePublicVisibilityEventEntity {
  @PrimaryGeneratedColumn('uuid') public id!: string;
  @Column({ name: 'course_id', type: 'uuid' }) public courseId!: string;
  @Column({ name: 'actor_id', type: 'uuid' }) public actorId!: string;
  @Column({ type: 'varchar', length: 32 }) public action!: CatalogVisibilityAction;
  @Column({ name: 'before_listing_state', type: 'varchar', length: 16 })
  public beforeListingState!: CatalogListingState;
  @Column({ name: 'before_listing_reason', type: 'varchar', length: 16 })
  public beforeListingReason!: CatalogListingReason;
  @Column({ name: 'before_restriction_scope', type: 'varchar', length: 24 })
  public beforeRestrictionScope!: CatalogRestrictionScope;
  @Column({ name: 'before_restriction_reason', type: 'varchar', length: 32 })
  public beforeRestrictionReason!: CatalogRestrictionReason;
  @Column({ name: 'after_listing_state', type: 'varchar', length: 16 })
  public afterListingState!: CatalogListingState;
  @Column({ name: 'after_listing_reason', type: 'varchar', length: 16 })
  public afterListingReason!: CatalogListingReason;
  @Column({ name: 'after_restriction_scope', type: 'varchar', length: 24 })
  public afterRestrictionScope!: CatalogRestrictionScope;
  @Column({ name: 'after_restriction_reason', type: 'varchar', length: 32 })
  public afterRestrictionReason!: CatalogRestrictionReason;
  @Column({ name: 'expected_course_version', type: 'integer' })
  public expectedCourseVersion!: number;
  @Column({ name: 'resulting_course_version', type: 'integer' })
  public resultingCourseVersion!: number;
  @Column({ name: 'affected_lesson_count', type: 'integer' })
  public affectedLessonCount!: number;
  @Column({ name: 'restriction_reason', type: 'varchar', length: 32, nullable: true })
  public commandRestrictionReason!: Nullable<CatalogRestrictionReason>;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) public createdAt!: Date;
}
