import type { Nullable } from '#shared/types/absence.types';

export interface ResolveImmutableContentProvenanceInput {
  readonly revisionId: string;
  readonly stableLessonId: string;
}

export interface ImmutableContentProvenance {
  readonly contentProvenanceId: Nullable<string>;
}
