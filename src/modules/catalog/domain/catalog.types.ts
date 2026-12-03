import type { Nullable } from '#shared/types/absence.types';

export type CatalogRevisionKind = 'INITIAL';
export type CatalogRevisionLifecycle =
  'DRAFT' | 'SUBMITTED' | 'ACCEPTED' | 'RETURNED' | 'SUPERSEDED';

export interface CatalogAuthoredLesson {
  readonly title: string;
  readonly order: number;
  readonly contentProvenanceId: Nullable<string>;
}

export interface CatalogAuthoredSnapshot {
  readonly title: string;
  readonly description: Nullable<string>;
  readonly priceAmount: number;
  readonly priceCurrency: string;
  readonly lessons: readonly CatalogAuthoredLesson[];
}

export interface AuthorCourse {
  readonly courseId: string;
  readonly ownerId: string;
  readonly currentInitialCandidateId: Nullable<string>;
  readonly currentPublishedRevisionId: Nullable<string>;
  readonly courseVersion: number;
  readonly updatedAt: Date;
}
