import {
  ImmutableContentProvenance,
  ResolveImmutableContentProvenanceInput,
} from '../contracts/immutable-content-provenance.contracts';

export const IMMUTABLE_CONTENT_PROVENANCE_PORT = Symbol('ImmutableContentProvenancePort');

export interface ImmutableContentProvenancePort {
  /**
   * Caller authorizes the selected immutable revision before this read.
   * Returns the exact opaque member value, or null for a missing, unsealed, or null-valued member.
   */
  resolve(input: ResolveImmutableContentProvenanceInput): Promise<ImmutableContentProvenance>;
}
