import { BadRequestException, HttpStatus } from '@nestjs/common';

import { CatalogAuthoringFailure } from '../../../application/contracts/catalog-authoring.contracts';
import { PublicProblemException } from '#shared/http/public-problem.exception';

export function throwCatalogAuthoringFailure(outcome: CatalogAuthoringFailure): never {
  switch (outcome.kind) {
    case 'media_source_invalid':
      throw new BadRequestException();
    case 'instructor_required':
      throw new PublicProblemException(HttpStatus.FORBIDDEN, 'catalog_instructor_required');
    case 'not_owner':
      throw new PublicProblemException(HttpStatus.FORBIDDEN, 'catalog_not_owner');
    case 'course_not_found':
      throw new PublicProblemException(HttpStatus.NOT_FOUND, 'course_not_found');
    case 'revision_not_found':
      throw new PublicProblemException(HttpStatus.NOT_FOUND, 'revision_not_found');
    case 'initial_candidate_superseded':
      throw new PublicProblemException(HttpStatus.CONFLICT, 'INITIAL_CANDIDATE_SUPERSEDED');
  }
}
