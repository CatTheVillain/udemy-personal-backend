import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'media_owner_ingest_leases' })
export class MediaOwnerIngestLeaseEntity {
  @PrimaryColumn({ name: 'owner_id', type: 'uuid' })
  public ownerId!: string;

  @Column({ name: 'admission_token', type: 'uuid' })
  public admissionToken!: string;

  @Column({ name: 'operation_id', type: 'uuid' })
  public operationId!: string;

  @Column({ name: 'work_ends_at', type: 'timestamptz' })
  public workEndsAt!: Date;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  public expiresAt!: Date;
}
