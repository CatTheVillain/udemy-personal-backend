import { Column, Entity, PrimaryColumn } from 'typeorm';

import {
  CatalogListingReason,
  CatalogListingState,
  CatalogRestrictionReason,
  CatalogRestrictionScope,
} from '../../../domain/catalog.types';
import { Nullable } from '#shared/types/absence.types';

@Entity({ name: 'catalog_course_public_visibility_states' })
export class CoursePublicVisibilityStateEntity {
  @PrimaryColumn({ name: 'course_id', type: 'uuid' }) public courseId!: string;
  @Column({ name: 'listing_state', type: 'varchar', length: 16 })
  public listingState!: CatalogListingState;
  @Column({ name: 'listing_reason', type: 'varchar', length: 16 })
  public listingReason!: CatalogListingReason;
  @Column({ name: 'restriction_scope', type: 'varchar', length: 24 })
  public restrictionScope!: CatalogRestrictionScope;
  @Column({ name: 'restriction_reason', type: 'varchar', length: 32 })
  public restrictionReason!: CatalogRestrictionReason;
  @Column({ name: 'course_version', type: 'integer' }) public courseVersion!: number;
  @Column({ name: 'current_event_id', type: 'uuid', nullable: true })
  public currentEventId!: Nullable<string>;
  @Column({ name: 'marker_history_id', type: 'uuid', nullable: true })
  public markerHistoryId!: Nullable<string>;
  @Column({ name: 'source_kind', type: 'varchar', length: 24 })
  public sourceKind!: 'INITIAL_MARKER' | 'MODERATION_EVENT';
}
