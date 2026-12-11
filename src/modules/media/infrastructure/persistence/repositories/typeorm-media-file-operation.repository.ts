import { EntityManager, Repository } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import type {
  MediaAdmitFileCommand,
  MediaAuthorScope,
  MediaAuthorSource,
  MediaSourceKind,
} from '../../../application/contracts/media-ingest.contracts';
import { MEDIA_DOCUMENT_BYTES } from '../../../application/contracts/media-source.contracts';
import { isSanitizedMediaMarkdown } from '../../../domain/media-markdown';
import {
  MediaFileOperationEntity,
  type MediaFileOperationState,
} from '../entities/media-file-operation.entity';
import { MediaSourceAssociationEntity } from '../entities/media-source-association.entity';
import {
  BOUNDED_STORED_MARKDOWN_SELECTION,
  MAX_STORED_MARKDOWN_BYTES,
} from './typeorm-media-source-association.repository';

interface MediaAuthorSourceRow {
  readonly stableLessonId: string;
  readonly kind: MediaSourceKind;
  readonly operationLocator: Nullable<string>;
  readonly state: Nullable<MediaFileOperationState>;
  readonly textDocument: unknown;
}

export class TypeOrmMediaFileOperationRepository {
  private readonly operations: Repository<MediaFileOperationEntity>;
  private readonly sources: Repository<MediaSourceAssociationEntity>;

  public constructor(manager: EntityManager) {
    this.operations = manager.getRepository(MediaFileOperationEntity);
    this.sources = manager.getRepository(MediaSourceAssociationEntity);
  }

  public async insert(operation: MediaFileOperationEntity): Promise<void> {
    await this.operations.insert(operation);
  }

  /** The scoped author draft and immutable association are established before locking the operation. */
  public async lockExact(
    command: MediaAdmitFileCommand,
  ): Promise<Nullable<MediaFileOperationEntity>> {
    return this.operations
      .createQueryBuilder('operation')
      .innerJoin(MediaSourceAssociationEntity, 'source', 'source.id = operation.associationId')
      .where('source.courseId = :courseId AND source.courseRevisionId = :revisionId', {
        courseId: command.courseId,
        revisionId: command.revisionId,
      })
      .andWhere('source.stableLessonId = :stableLessonId AND operation.locator = :locator', {
        stableLessonId: command.stableLessonId,
        locator: command.operationLocator,
      })
      .setLock('pessimistic_write')
      .getOne();
  }

  public async save(operation: MediaFileOperationEntity): Promise<void> {
    await this.operations.update(operation.id, {
      admissionCount: operation.admissionCount,
      putCount: operation.putCount,
      headCount: operation.headCount,
      receiptKind: operation.receiptKind,
      receiptByteLength: operation.receiptByteLength,
      receiptSha256: operation.receiptSha256,
      receiptMarker: operation.receiptMarker,
      receiptAcceptedAt: operation.receiptAcceptedAt,
      fence: operation.fence,
      effectAdmissionToken: operation.effectAdmissionToken,
      effectToken: operation.effectToken,
      effectAction: operation.effectAction,
      getAuthorized: operation.getAuthorized,
      state: operation.state,
      verifiedAt: operation.verifiedAt,
    });
  }

  public async listSources(
    scope: MediaAuthorScope,
  ): Promise<Nullable<readonly MediaAuthorSource[]>> {
    const rows = await this.sources
      .createQueryBuilder('source')
      .leftJoin(MediaFileOperationEntity, 'operation', 'operation.associationId = source.id')
      .select('source.stableLessonId', 'stableLessonId')
      .addSelect('source.contentKind', 'kind')
      .addSelect('operation.locator', 'operationLocator')
      .addSelect('operation.state', 'state')
      .addSelect(BOUNDED_STORED_MARKDOWN_SELECTION, 'textDocument')
      .where('source.courseId = :courseId AND source.courseRevisionId = :revisionId', {
        courseId: scope.courseId,
        revisionId: scope.revisionId,
      })
      .setParameter('maxTextBytes', MAX_STORED_MARKDOWN_BYTES)
      .orderBy('source.stableLessonId', 'ASC')
      .getRawMany<MediaAuthorSourceRow>();

    const sources: MediaAuthorSource[] = [];
    for (const row of rows) {
      if (row.kind === 'TEXT') {
        if (!isSanitizedMediaMarkdown(row.textDocument, MEDIA_DOCUMENT_BYTES)) return null;
        sources.push({ stableLessonId: row.stableLessonId, kind: row.kind, state: 'READY' });
        continue;
      }
      if (row.operationLocator === null || row.state === null) return null;
      sources.push({
        stableLessonId: row.stableLessonId,
        kind: row.kind,
        state: row.state === 'PENDING' ? 'NOT_READY' : row.state,
        operationLocator: row.operationLocator,
      });
    }
    return sources;
  }
}
