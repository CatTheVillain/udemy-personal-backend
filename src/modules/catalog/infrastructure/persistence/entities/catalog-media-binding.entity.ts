import { Column, Entity, PrimaryColumn } from 'typeorm';
import type { MediaContentKind } from '../../../../media/application/contracts/media-source.contracts';

@Entity({ name: 'catalog_media_bindings' })
export class CatalogMediaBindingEntity {
  @PrimaryColumn({ name: 'catalog_snapshot_id', type: 'uuid' }) public catalogSnapshotId!: string;
  @PrimaryColumn({ name: 'stable_lesson_id', type: 'uuid' }) public stableLessonId!: string;
  @Column({ name: 'content_provenance_id', type: 'varchar', length: 512 })
  public contentProvenanceId!: string;
  @Column({ name: 'content_ref', type: 'varchar', length: 512 }) public contentRef!: string;
  @Column({ name: 'lesson_content_version', type: 'bigint' }) public lessonContentVersion!: string;
  @Column({ name: 'content_kind', type: 'varchar', length: 5 })
  public contentKind!: MediaContentKind;
}
