import type { Nullable, Optional } from '#shared/types/absence.types';

import { EntityManager } from 'typeorm';

import type {
  MediaCatalogBindingBatchEntry,
  MediaCatalogBindingBatchRequest,
  MediaCatalogBindingBatchResult,
  MediaCatalogBindingBridge,
  MediaCatalogBindingConstructResult,
  MediaCatalogBindingObservation,
} from '../../application/contracts/media-catalog-binding.contracts';
import { MEDIA_DOCUMENT_BYTES } from '../../application/contracts/media-source.contracts';
import { isSanitizedMediaMarkdown } from '../../domain/media-markdown';
import {
  MediaAssociationFacts,
  TypeOrmMediaSourceAssociationRepository,
} from './repositories/typeorm-media-source-association.repository';

export interface MediaLockedRevisionInput {
  readonly manager: EntityManager;
  readonly courseRevisionId: string;
}

/** Reuses the caller's live transaction and captures one immutable revision. */
export class TypeOrmMediaCatalogBindingFactory {
  public static createForLockedRevision(
    input: MediaLockedRevisionInput,
  ): MediaCatalogBindingConstructResult {
    if (!input.manager.queryRunner?.isTransactionActive) return { kind: 'UNAVAILABLE' };
    return { kind: 'CONSTRUCTED', bridge: new TypeOrmMediaCatalogBindingBridge(input) };
  }
}

class TypeOrmMediaCatalogBindingBridge implements MediaCatalogBindingBridge {
  private readonly associations: TypeOrmMediaSourceAssociationRepository;

  public constructor(private readonly input: MediaLockedRevisionInput) {
    this.associations = new TypeOrmMediaSourceAssociationRepository(input.manager);
  }

  public async resolveBatch(
    request: MediaCatalogBindingBatchRequest,
  ): Promise<MediaCatalogBindingBatchResult> {
    if (
      !this.input.manager.queryRunner?.isTransactionActive ||
      request.entries.some(
        (entry) =>
          typeof entry.stableLessonId !== 'string' ||
          (entry.contentProvenanceId !== null && typeof entry.contentProvenanceId !== 'string'),
      )
    ) {
      return { kind: 'UNAVAILABLE' };
    }

    try {
      const rows = request.entries.some((entry) => entry.contentProvenanceId !== null)
        ? await this.associations.readRevision(this.input.courseRevisionId)
        : [];
      const facts = new Map<string, Nullable<MediaAssociationFacts>>();
      for (const row of rows) {
        facts.set(row.stableLessonId, facts.has(row.stableLessonId) ? null : row);
      }
      return {
        kind: 'RESOLVED',
        observations: request.entries.map((entry) =>
          correlateBinding(entry, facts.get(entry.stableLessonId)),
        ),
      };
    } catch {
      return { kind: 'UNAVAILABLE' };
    }
  }
}

function correlateBinding(
  entry: MediaCatalogBindingBatchEntry,
  fact: Optional<Nullable<MediaAssociationFacts>>,
): MediaCatalogBindingObservation {
  const { stableLessonId, contentProvenanceId } = entry;
  if (contentProvenanceId === null) return { kind: 'ABSENT', stableLessonId, contentProvenanceId };
  const mismatch = { kind: 'TYPE_MISMATCH' as const, stableLessonId, contentProvenanceId };
  if (fact === undefined || fact === null || fact.contentProvenanceId !== contentProvenanceId) {
    return mismatch;
  }
  const { contentKind, contentRef } = fact;
  const version = Number(fact.bindingVersion);
  if (
    (contentKind !== 'TEXT' && contentKind !== 'VIDEO' && contentKind !== 'PDF') ||
    typeof contentRef !== 'string' ||
    contentRef.length === 0 ||
    contentRef.length > 512 ||
    typeof fact.bindingVersion !== 'string' ||
    !/^(0|[1-9]\d*)$/u.test(fact.bindingVersion) ||
    !Number.isSafeInteger(version)
  )
    return mismatch;

  if (contentKind === 'TEXT') {
    if (
      !fact.textPresent ||
      fact.fileState !== null ||
      fact.verified ||
      !isSanitizedMediaMarkdown(fact.textDocument, MEDIA_DOCUMENT_BYTES)
    )
      return mismatch;
  } else {
    if (fact.textPresent) return mismatch;
    if (!fact.verified && (fact.fileState === 'PENDING' || fact.fileState === 'FAILED')) {
      return { kind: 'NOT_READY', stableLessonId, contentProvenanceId };
    }
    if (fact.fileState !== 'READY' || !fact.verified) return mismatch;
  }
  return {
    kind: 'READY',
    stableLessonId,
    contentProvenanceId,
    contentKind,
    contentRef,
    lessonContentVersion: version,
  };
}
