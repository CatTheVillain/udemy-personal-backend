import type { Nullable } from '#shared/types/absence.types';

import { Column, Entity, PrimaryColumn } from 'typeorm';

import type { MediaContentKind } from '../../../application/contracts/media-source.contracts';
import type { SanitizedMarkdown } from '../../../domain/media-markdown';

@Entity({ name: 'media_source_associations' })
export class MediaSourceAssociationEntity {
  @PrimaryColumn({ type: 'uuid' }) public id!: string;
  @Column({ name: 'course_id', type: 'uuid' }) public courseId!: string;
  @Column({ name: 'course_revision_id', type: 'uuid' }) public courseRevisionId!: string;
  @Column({ name: 'stable_lesson_id', type: 'uuid' }) public stableLessonId!: string;
  @Column({ name: 'content_provenance_id', type: 'varchar', length: 512 })
  public contentProvenanceId!: string;
  @Column({ name: 'content_kind', type: 'varchar', length: 5 })
  public contentKind!: MediaContentKind;
  @Column({ name: 'content_ref', type: 'varchar', length: 512 }) public contentRef!: string;
  @Column({ name: 'binding_version', type: 'bigint' }) public bindingVersion!: string;
  @Column({ name: 'text_document', type: 'jsonb', nullable: true })
  public textDocument!: Nullable<SanitizedMarkdown>;
}
