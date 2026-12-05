export interface ResolveCatalogRestrictionInput {
  readonly actorId: string;
  readonly courseId: string;
}

export interface CatalogRestriction {
  readonly restricted: boolean;
  readonly publicReason: Nullable<string>;
}
import { Nullable } from '#shared/types/absence.types';
