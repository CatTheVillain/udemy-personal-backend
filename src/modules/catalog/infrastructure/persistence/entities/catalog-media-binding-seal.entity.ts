import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'catalog_media_binding_seals' })
export class CatalogMediaBindingSealEntity {
  @PrimaryColumn({ name: 'catalog_snapshot_id', type: 'uuid' }) public catalogSnapshotId!: string;
  @Column({ name: 'membership_count', type: 'integer' }) public membershipCount!: number;
  @Column({ name: 'binding_count', type: 'integer' }) public bindingCount!: number;
  @Column({ name: 'absence_count', type: 'integer' }) public absenceCount!: number;
}
