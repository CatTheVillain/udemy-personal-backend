export interface EffectiveMinorRevisionQuery {
  readonly acquiredRevisionId: string;
  readonly currentPublishedRevisionId: string;
}

export interface EffectiveMinorRevision {
  readonly effectiveRevisionId: string;
  readonly kind: 'INITIAL' | 'MINOR' | 'ADDITIVE' | 'SUBSTANTIAL';
}
