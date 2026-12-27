import type { Nullable } from '#shared/types/absence.types';

import type {
  MediaAdmittedLesson,
  MediaImmutableContentRef,
  MediaPresentationPointer,
  MediaReadExactContentResult,
} from '../../../application/contracts/media-immutable-content.contracts';
import {
  MEDIA_DOCUMENT_BYTES,
  type MediaContentKind,
} from '../../../application/contracts/media-source.contracts';
import type {
  MediaContentReadiness,
  MediaFinalizeFacts,
  MediaReadinessGeneration,
} from '../../../application/interfaces/media-immutable-content.persistence';
import { isSanitizedMediaMarkdown, type SanitizedMarkdown } from '../../../domain/media-markdown';

export interface MediaContentIdentityRow {
  readonly id: string;
  readonly content_kind: MediaContentKind;
  readonly content_ref: string;
  readonly binding_version: string;
}
export interface MediaContentRow extends MediaContentIdentityRow {
  readonly course_id: string;
  readonly course_revision_id: string;
  readonly stable_lesson_id: string;
  readonly content_provenance_id: string;
  readonly owner_id: string;
  readonly state: 'PENDING' | 'READY' | 'FAILED';
  readonly expected_content_version: Nullable<string>;
  readonly ready_receipt_id: Nullable<string>;
  readonly is_ready: boolean;
  readonly text_document: Nullable<SanitizedMarkdown>;
}
export interface MediaContentReservationRow extends MediaContentIdentityRow {
  readonly course_id: string;
  readonly course_revision_id: string;
  readonly stable_lesson_id: string;
  readonly content_provenance_id: string;
  readonly owner_id: string;
  readonly request_digest: string;
  readonly session_id: Nullable<string>;
  readonly initial_intent_id: Nullable<string>;
}

export interface MediaFinalizeFactsRow {
  readonly session_id: string;
  readonly intent_id: string;
  readonly verified: boolean;
  readonly exact: boolean;
  readonly current_fence: Nullable<boolean>;
  readonly eligible: Nullable<boolean>;
}

export interface MediaPresentationRow {
  readonly active_ref: Nullable<string>;
  readonly content_version: string;
}

export class MediaImmutableContentPersistenceMapper {
  public static toReference(row: MediaContentIdentityRow): MediaImmutableContentRef {
    const base = {
      contentRef: row.content_ref,
      bindingVersion: this.toVersion(row.binding_version),
    };
    return row.content_kind === 'TEXT'
      ? { kind: 'TEXT', textRevisionId: row.id, ...base }
      : { kind: row.content_kind, generationId: row.id, ...base };
  }

  public static toContentReadiness(row: MediaContentRow): MediaContentReadiness {
    return {
      reference: this.toReference(row),
      state: row.state,
      isReady:
        row.is_ready &&
        (row.content_kind !== 'TEXT' ||
          isSanitizedMediaMarkdown(row.text_document, MEDIA_DOCUMENT_BYTES)),
    };
  }

  public static toReadinessGeneration(row: MediaContentRow): MediaReadinessGeneration {
    return {
      ...this.toContentReadiness(row),
      lesson: { courseId: row.course_id, stableLessonId: row.stable_lesson_id },
      expectedContentVersion:
        row.expected_content_version === null ? null : this.toVersion(row.expected_content_version),
      readyReceiptId: row.ready_receipt_id,
    };
  }

  public static toExactContent(row: MediaContentRow): MediaReadExactContentResult {
    const { isReady, reference } = this.toContentReadiness(row);
    if (!isReady) return { kind: 'NOT_READY' };
    if (reference.kind !== 'TEXT') return { kind: 'READY', reference };
    if (row.text_document === null) return { kind: 'NOT_READY' };
    return { kind: 'READY', reference, document: row.text_document };
  }

  public static toFinalizeFacts(row: MediaFinalizeFactsRow): MediaFinalizeFacts {
    return {
      sessionId: row.session_id,
      intentId: row.intent_id,
      verified: row.verified,
      exact: row.exact,
      currentFence: row.current_fence === true,
      eligible: row.eligible === true,
    };
  }

  public static toPresentationPointer(row: MediaPresentationRow): MediaPresentationPointer {
    return { activeRef: row.active_ref, contentVersion: this.toVersion(row.content_version) };
  }

  public static toVersion(value: string): number {
    const version = Number(value);
    if (!/^(0|[1-9][0-9]*)$/u.test(value) || !Number.isSafeInteger(version)) {
      throw new Error('Media persistence has an invalid version.');
    }
    return version;
  }

  public static matchesReservation(
    row: MediaContentReservationRow,
    scope: MediaAdmittedLesson,
    requestDigest: string,
  ): boolean {
    const { association, contentKind, ownerId } = scope;
    return (
      row.course_id === association.courseId.toLowerCase() &&
      row.course_revision_id === association.courseRevisionId.toLowerCase() &&
      row.stable_lesson_id === association.stableLessonId.toLowerCase() &&
      row.content_provenance_id === association.contentProvenanceId &&
      row.content_kind === contentKind &&
      row.owner_id === ownerId.toLowerCase() &&
      row.request_digest === requestDigest
    );
  }
}
