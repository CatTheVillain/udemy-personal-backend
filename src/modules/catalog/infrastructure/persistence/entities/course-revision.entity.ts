import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';

import { CatalogRevisionKind, CatalogRevisionLifecycle } from '../../../domain/catalog.types';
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
  @Column({ name: 'initial_generation', type: 'integer' }) public initialGeneration!: number;
  @Column({ name: 'kind', type: 'varchar', length: 16 }) public kind!: CatalogRevisionKind;
  @Column({ name: 'lifecycle', type: 'varchar', length: 16 })
  public lifecycle!: CatalogRevisionLifecycle;
  @Column({ type: 'varchar', length: 200 }) public title!: string;
  @Column({ type: 'varchar', length: 5000, nullable: true }) public description!: Nullable<string>;
  @Column({ name: 'price_amount', type: 'bigint', transformer: SAFE_BIGINT_TRANSFORMER })
  public priceAmount!: number;
  @Column({ name: 'price_currency', type: 'char', length: 3 }) public priceCurrency!: string;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) public createdAt!: Date;
}
