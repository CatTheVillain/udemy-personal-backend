import {
  ArgumentsHost,
  BadRequestException,
  Catch,
  ExceptionFilter,
  HttpStatus,
} from '@nestjs/common';

import { PublicProblemException } from '#shared/http/public-problem.exception';
import { ProblemDetailsFilter } from '#shared/http/problem-details.filter';

export function throwCatalogNotPublic(): never {
  throw new PublicProblemException(HttpStatus.NOT_FOUND, 'catalog_not_public');
}

@Catch(BadRequestException)
export class CatalogPublicValidationFilter implements ExceptionFilter {
  public catch(_exception: BadRequestException, host: ArgumentsHost): void {
    new ProblemDetailsFilter().catch(
      new PublicProblemException(HttpStatus.BAD_REQUEST, 'validation_error'),
      host,
    );
  }
}
