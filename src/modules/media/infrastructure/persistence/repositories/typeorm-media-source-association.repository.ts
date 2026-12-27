import type { Nullable } from '#shared/types/absence.types';

import { EntityManager, Repository } from 'typeorm';

import { MEDIA_DOCUMENT_BYTES } from '../../../application/contracts/media-source.contracts';
import type { MediaServingTrustedTuple } from '../../../application/contracts/media-serving-read.contracts';
import { isSanitizedMediaMarkdown, type SanitizedMarkdown } from '../../../domain/media-markdown';
import { MediaFileOperationEntity } from '../entities/media-file-operation.entity';
import { MediaSourceAssociationEntity } from '../entities/media-source-association.entity';

export interface MediaAssociationFacts {
  readonly stableLessonId: string;
  readonly contentProvenanceId: string;
  readonly contentKind: string;
  readonly contentRef: string;
  readonly bindingVersion: string;
  readonly textPresent: boolean;
  readonly textDocument: unknown;
  readonly fileState: Nullable<string>;
  readonly verified: boolean;
}

interface MediaBindingVersionRow {
  readonly version: string;
}

export type ExactLegacyServingText =
  | { readonly kind: 'READY_TEXT'; readonly document: SanitizedMarkdown }
  | { readonly kind: 'ABSENT' | 'UNAVAILABLE' };

const MAX_BINDING_VERSION = BigInt(Number.MAX_SAFE_INTEGER);
// Allow JSON keys and separators for the parser's small nodes and escaping of authored text.
export const MAX_STORED_MARKDOWN_BYTES = 64 * MEDIA_DOCUMENT_BYTES;
export const BOUNDED_STORED_MARKDOWN_SELECTION =
  'CASE WHEN octet_length(CAST(source.textDocument AS text)) <= :maxTextBytes THEN source.textDocument END';

export class TypeOrmMediaSourceAssociationRepository {
  private readonly associations: Repository<MediaSourceAssociationEntity>;

  public constructor(manager: EntityManager) {
    this.associations = manager.getRepository(MediaSourceAssociationEntity);
  }

  /** Catalog serializes the owning course before allocating a binding version. */
  public async nextBindingVersion(courseId: string, stableLessonId: string): Promise<string> {
    const row = await this.associations
      .createQueryBuilder('source')
      .select('source.bindingVersion', 'version')
      .where('source.courseId = :courseId AND source.stableLessonId = :stableLessonId', {
        courseId,
        stableLessonId,
      })
      .orderBy('source.bindingVersion', 'DESC')
      .limit(1)
      .getRawOne<MediaBindingVersionRow>();
    const next = row === undefined ? 0n : BigInt(row.version) + 1n;
    if (next > MAX_BINDING_VERSION) throw new Error('Media binding version exhausted.');
    return next.toString();
  }

  public async insert(source: MediaSourceAssociationEntity): Promise<void> {
    await this.associations.save(source);
  }

  public async readRevision(courseRevisionId: string): Promise<readonly MediaAssociationFacts[]> {
    return this.associations
      .createQueryBuilder('source')
      .leftJoin(
        MediaFileOperationEntity,
        'operation',
        'operation.associationId = source.id AND operation.contentKind = source.contentKind',
      )
      .select('source.stableLessonId', 'stableLessonId')
      .addSelect('source.contentProvenanceId', 'contentProvenanceId')
      .addSelect('source.contentKind', 'contentKind')
      .addSelect('source.contentRef', 'contentRef')
      .addSelect('source.bindingVersion', 'bindingVersion')
      .addSelect('source.textDocument IS NOT NULL', 'textPresent')
      .addSelect(BOUNDED_STORED_MARKDOWN_SELECTION, 'textDocument')
      .addSelect('operation.state', 'fileState')
      .addSelect('operation.verifiedAt IS NOT NULL', 'verified')
      .where('source.courseRevisionId = :courseRevisionId', { courseRevisionId })
      .setParameter('maxTextBytes', MAX_STORED_MARKDOWN_BYTES)
      .getRawMany<MediaAssociationFacts>();
  }

  /**
   * Legacy is a separate immutable lane: all server-derived tuple components must
   * match one association. It is intentionally TEXT-only; legacy files have no
   * durable finalize receipt/handle and therefore stay unavailable.
   */
  public async findExactServingText(
    input: MediaServingTrustedTuple,
  ): Promise<ExactLegacyServingText> {
    const source = await this.associations
      .createQueryBuilder('source')
      .select(BOUNDED_STORED_MARKDOWN_SELECTION, 'textDocument')
      .addSelect('source.contentKind', 'contentKind')
      .where(
        `source.courseId = :courseId AND source.courseRevisionId = :courseRevisionId
         AND source.stableLessonId = :stableLessonId
         AND source.contentProvenanceId = :contentProvenanceId
         AND source.contentRef = :contentRef AND source.contentKind = :contentKind
         AND source.bindingVersion = :bindingVersion`,
        {
          courseId: input.courseId,
          courseRevisionId: input.authorizedContentRevisionId,
          stableLessonId: input.stableLessonId,
          contentProvenanceId: input.contentProvenanceId,
          contentRef: input.contentRef,
          contentKind: input.contentKind,
          bindingVersion: input.lessonContentVersion,
        },
      )
      .setParameter('maxTextBytes', MAX_STORED_MARKDOWN_BYTES)
      .getRawOne<{ readonly textDocument: unknown; readonly contentKind: string }>();
    if (source === undefined) return { kind: 'ABSENT' };
    if (source.contentKind !== 'TEXT') return { kind: 'UNAVAILABLE' };
    return isSanitizedMediaMarkdown(source.textDocument, MEDIA_DOCUMENT_BYTES)
      ? { kind: 'READY_TEXT', document: source.textDocument }
      : { kind: 'UNAVAILABLE' };
  }
}
