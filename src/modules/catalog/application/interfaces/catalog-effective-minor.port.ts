import {
  EffectiveMinorRevision,
  EffectiveMinorRevisionQuery,
} from '../contracts/catalog-effective-minor.contracts';

export const EFFECTIVE_MINOR_REVISION_PORT = Symbol('EffectiveMinorRevisionPort');

export interface EffectiveMinorRevisionPort {
  resolve(query: EffectiveMinorRevisionQuery): Promise<EffectiveMinorRevision>;
}
