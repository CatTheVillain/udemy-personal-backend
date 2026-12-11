import { Column, Entity, PrimaryColumn } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import type { MediaFileKind } from '../../../application/contracts/media-source.contracts';

export type MediaFileOperationState = 'PENDING' | 'READY' | 'FAILED';
export type MediaEffectAction = 'PUT' | 'HEAD';

@Entity({ name: 'media_file_operations' })
export class MediaFileOperationEntity {
  @PrimaryColumn({ type: 'uuid' }) public id!: string;
  @Column({ name: 'association_id', type: 'uuid' }) public associationId!: string;
  @Column({ name: 'content_kind', type: 'varchar', length: 5 }) public contentKind!: MediaFileKind;
  @Column({ type: 'varchar', length: 128 }) public locator!: string;
  @Column({ name: 'generation_id', type: 'uuid' }) public generationId!: string;
  @Column({ name: 'object_key_suffix', type: 'varchar', length: 32 })
  public objectKeySuffix!: string;
  @Column({ name: 'storage_marker', type: 'varchar', length: 64 }) public storageMarker!: string;
  @Column({ name: 'expected_sha256', type: 'varchar', length: 64 }) public expectedSha256!: string;
  @Column({ name: 'expected_byte_length', type: 'integer' }) public expectedByteLength!: number;
  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'clock_timestamp()' })
  public createdAt!: Date;
  @Column({ type: 'varchar', length: 7 }) public state!: MediaFileOperationState;
  @Column({ name: 'verified_at', type: 'timestamptz', nullable: true })
  public verifiedAt!: Nullable<Date>;
  @Column({ name: 'admission_count', type: 'integer', default: 0 })
  public admissionCount!: number;
  @Column({ name: 'put_count', type: 'integer', default: 0 })
  public putCount!: number;
  @Column({ name: 'head_count', type: 'integer', default: 0 })
  public headCount!: number;
  @Column({ name: 'receipt_kind', type: 'varchar', length: 5, nullable: true })
  public receiptKind!: Nullable<MediaFileKind>;
  @Column({ name: 'receipt_byte_length', type: 'integer', nullable: true })
  public receiptByteLength!: Nullable<number>;
  @Column({ name: 'receipt_sha256', type: 'varchar', length: 64, nullable: true })
  public receiptSha256!: Nullable<string>;
  @Column({ name: 'receipt_marker', type: 'varchar', length: 64, nullable: true })
  public receiptMarker!: Nullable<string>;
  @Column({ name: 'receipt_accepted_at', type: 'timestamptz', nullable: true })
  public receiptAcceptedAt!: Nullable<Date>;
  @Column({ type: 'uuid', nullable: true })
  public fence!: Nullable<string>;
  @Column({ name: 'effect_admission_token', type: 'uuid', nullable: true })
  public effectAdmissionToken!: Nullable<string>;
  @Column({ name: 'effect_token', type: 'uuid', nullable: true })
  public effectToken!: Nullable<string>;
  @Column({ name: 'effect_action', type: 'varchar', length: 4, nullable: true })
  public effectAction!: Nullable<MediaEffectAction>;
  @Column({ name: 'get_authorized', type: 'boolean', default: false })
  public getAuthorized!: boolean;
}
