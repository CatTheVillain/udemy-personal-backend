import { ImmutableContentProvenancePort } from './immutable-content-provenance.port';
import { StableLessonMembershipPort } from './stable-lesson-membership.port';

/** Groups immutable lesson reads bound to one Catalog transaction manager. */
export interface CatalogImmutableLessonReadScopedPorts {
  readonly membership: StableLessonMembershipPort;
  readonly provenance: ImmutableContentProvenancePort;
}
