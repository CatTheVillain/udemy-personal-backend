import { Column, Entity, PrimaryColumn } from 'typeorm';

/** Marks a Course as publicly listed through one immutable publication-history record. */
@Entity({ name: 'catalog_course_public_listings' })
export class CoursePublicListingEntity {
  @PrimaryColumn({ name: 'course_id', type: 'uuid' }) public courseId!: string;
  @Column({ name: 'publication_history_id', type: 'uuid' }) public publicationHistoryId!: string;
}
