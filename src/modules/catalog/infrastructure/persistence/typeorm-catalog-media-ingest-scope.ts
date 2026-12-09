import type { EntityManager } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';

import type {
  MediaAuthorScope,
  MediaIngestFailure,
} from '../../../media/application/contracts/media-ingest.contracts';
import { TypeOrmCatalogAuthoringRepository } from './repositories/typeorm-catalog-authoring.repository';
import { TypeOrmInstructorAuthorizationAdapter } from './repositories/typeorm-instructor-authorization.adapter';

/** Catalog serializes Identity, Course and revision before Media may lock its file operation. */
export async function lockCatalogMediaIngestDraft(
  manager: EntityManager,
  scope: MediaAuthorScope,
): Promise<Nullable<MediaIngestFailure>> {
  const instructor = new TypeOrmInstructorAuthorizationAdapter(manager);
  if (!(await instructor.hasInstructorRight(scope.actorId))) return 'INSTRUCTOR_REQUIRED';
  const draft = await new TypeOrmCatalogAuthoringRepository(manager).lockExactAuthorableMediaDraft(
    scope,
  );
  return draft === 'LOCKED' ? null : draft;
}
