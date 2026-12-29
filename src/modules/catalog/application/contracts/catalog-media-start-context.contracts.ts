import type { MediaContentKind } from '../../../media/application/contracts/media-source.contracts';

export interface CatalogMediaStartSelector {
  readonly courseId: string;
  readonly targetRevisionId: string;
  readonly stableLessonId: string;
}

export interface CatalogMediaStartOwnerHintInput {
  readonly actorId: string;
  readonly courseId: string;
}

export interface CatalogMediaStartContextRequest {
  readonly actorId: string;
  readonly selector: CatalogMediaStartSelector;
  readonly requestedKind: MediaContentKind;
}

export interface CatalogMediaStartAdmittedFacts {
  readonly ownerId: string;
  readonly courseId: string;
  readonly courseRevisionId: string;
  readonly stableLessonId: string;
  readonly contentProvenanceId: string;
  readonly contentKind: MediaContentKind;
}

export type CatalogMediaStartContextDecision =
  | { readonly kind: 'ALLOWED'; readonly facts: CatalogMediaStartAdmittedFacts }
  | { readonly kind: 'DENIED' };

export interface CatalogMediaStartContextReader {
  /** An unlocked pre-filter. Ownership must be checked again under the Course lock. */
  hasOwnerHint(input: CatalogMediaStartOwnerHintInput): Promise<boolean>;

  /** Reads the exact persisted scope while holding the Course, revision and membership locks. */
  lockAndReadSelectedDraftLesson(
    input: CatalogMediaStartContextRequest,
  ): Promise<CatalogMediaStartContextDecision>;
}
