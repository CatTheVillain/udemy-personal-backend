import { Column, Entity, PrimaryColumn } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';

import type {
  CatalogMediaBindingPreparationOutcome,
  CatalogMediaBindingPreparationState,
} from '../../../application/contracts/catalog-media-binding-preparation.contracts';

@Entity({ name: 'catalog_media_binding_preparation_receipts' })
export class CatalogMediaBindingPreparationReceiptEntity {
  @PrimaryColumn({ name: 'catalog_snapshot_id', type: 'uuid' }) public catalogSnapshotId!: string;
  @Column({ name: 'course_id', type: 'uuid' }) public courseId!: string;
  @Column({ name: 'publication_history_id', type: 'uuid' }) public publicationHistoryId!: string;
  @Column({ type: 'varchar', length: 24 }) public state!: CatalogMediaBindingPreparationState;
  @Column({ name: 'last_outcome', type: 'varchar', length: 24, nullable: true })
  public lastOutcome!: Nullable<CatalogMediaBindingPreparationOutcome>;
  @Column({ type: 'integer' }) public attempts!: number;
  @Column({ name: 'next_attempt_at', type: 'timestamptz', nullable: true })
  public nextAttemptAt!: Nullable<Date>;
  @Column({ name: 'completed_at', type: 'timestamptz', nullable: true })
  public completedAt!: Nullable<Date>;
  @Column({ name: 'abi_version', type: 'varchar', length: 32, nullable: true })
  public abiVersion!: Nullable<string>;
  @Column({ name: 'facts_digest', type: 'varchar', length: 64, nullable: true })
  public factsDigest!: Nullable<string>;
  @Column({ name: 'membership_count', type: 'integer', nullable: true })
  public membershipCount!: Nullable<number>;
  @Column({ name: 'binding_count', type: 'integer', nullable: true })
  public bindingCount!: Nullable<number>;
  @Column({ name: 'absence_count', type: 'integer', nullable: true })
  public absenceCount!: Nullable<number>;
}
