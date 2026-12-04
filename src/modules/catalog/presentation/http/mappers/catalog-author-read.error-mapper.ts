import {
  ArgumentsHost,
  BadRequestException,
  Catch,
  ExceptionFilter,
  HttpStatus,
} from '@nestjs/common';

import { CatalogAuthorReadOutcome } from '../../../application/contracts/catalog-author-read.contracts';
import { PublicProblemException } from '#shared/http/public-problem.exception';
import { ProblemDetailsFilter } from '#shared/http/problem-details.filter';

type CatalogAuthorReadFailure = Exclude<
  CatalogAuthorReadOutcome,
  { readonly kind: 'list' } | { readonly kind: 'found' }
>;

export function throwCatalogAuthorReadFailure(outcome: CatalogAuthorReadFailure): never {
  switch (outcome.kind) {
    case 'instructor_required':
      throw new PublicProblemException(HttpStatus.FORBIDDEN, 'catalog_instructor_required');
    case 'not_owner':
      throw new PublicProblemException(HttpStatus.FORBIDDEN, 'catalog_not_owner');
    case 'course_not_found':
      throw new PublicProblemException(HttpStatus.NOT_FOUND, 'course_not_found');
  }
}

@Catch(BadRequestException)
export class CatalogAuthorReadValidationFilter implements ExceptionFilter {
  public catch(_exception: BadRequestException, host: ArgumentsHost): void {
    new ProblemDetailsFilter().catch(
      new PublicProblemException(HttpStatus.BAD_REQUEST, 'validation_error'),
      host,
    );
  }
}
