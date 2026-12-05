import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';

import {
  CatalogReviewClassification,
  CatalogRevisionPersistenceKind,
  CatalogRevisionLifecycle,
} from '../../../domain/catalog.types';
import { Nullable } from '#shared/types/absence.types';

const SAFE_BIGINT_TRANSFORMER = {
  from(value: string | number): number {
    const result = Number(value);
    if (!Number.isSafeInteger(result) || result < 0) {
      throw new Error('Catalog price amount is outside the supported integer range.');
    }
    return result;
  },
  to(value: number): string {
    return value.toString();
  },
};

@Entity({ name: 'catalog_course_revisions' })
export class CourseRevisionEntity {
  @PrimaryGeneratedColumn('uuid') public id!: string;
  @Column({ name: 'course_id', type: 'uuid' }) public courseId!: string;
  @Column({ name: 'revision_number', type: 'integer' }) public revisionNumber!: number;
  @Column({ name: 'initial_generation', type: 'integer', nullable: true })
  public initialGeneration!: Nullable<number>;
  @Column({ name: 'kind', type: 'varchar', length: 16 })
  public kind!: CatalogRevisionPersistenceKind;
  @Column({ name: 'source_revision_id', type: 'uuid', nullable: true })
  public sourceRevisionId!: Nullable<string>;
  @Column({ name: 'base_course_version', type: 'integer', nullable: true })
  public baseCourseVersion!: Nullable<number>;
  @Column({ name: 'minor_lineage_root_revision_id', type: 'uuid', nullable: true })
  public minorLineageRootRevisionId!: Nullable<string>;
  @Column({ name: 'lifecycle', type: 'varchar', length: 16 })
  public lifecycle!: CatalogRevisionLifecycle;
  @Column({ type: 'varchar', length: 200 }) public title!: string;
  @Column({ type: 'varchar', length: 5000, nullable: true }) public description!: Nullable<string>;
  @Column({ name: 'price_amount', type: 'bigint', transformer: SAFE_BIGINT_TRANSFORMER })
  public priceAmount!: number;
  @Column({ name: 'price_currency', type: 'char', length: 3 }) public priceCurrency!: string;
  @Column({ name: 'submitted_by_id', type: 'uuid', nullable: true })
  public submittedById!: Nullable<string>;
  @Column({ name: 'submitted_at', type: 'timestamptz', nullable: true })
  public submittedAt!: Nullable<Date>;
  @Column({ name: 'reviewed_by_id', type: 'uuid', nullable: true })
  public reviewedById!: Nullable<string>;
  @Column({ name: 'reviewed_at', type: 'timestamptz', nullable: true })
  public reviewedAt!: Nullable<Date>;
  @Column({ name: 'resolved_classification', type: 'varchar', length: 16, nullable: true })
  public resolvedClassification!: Nullable<CatalogReviewClassification>;
  @Column({ name: 'review_reason', type: 'varchar', length: 5000, nullable: true })
  public reviewReason!: Nullable<string>;
  @Column({ name: 'reviewed_source_revision_id', type: 'uuid', nullable: true })
  public reviewedSourceRevisionId!: Nullable<string>;
  @Column({ name: 'reviewed_course_version', type: 'integer', nullable: true })
  public reviewedCourseVersion!: Nullable<number>;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) public createdAt!: Date;
}
