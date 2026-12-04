import { Inject, Injectable } from '@nestjs/common';

import {
  CatalogAuthorDetailCommand,
  CatalogAuthorDetailReadOutcome,
  CatalogAuthorListCommand,
  CatalogAuthorListOutcome,
} from '../contracts/catalog-author-read.contracts';
import { CATALOG_TRANSACTION_PORT, CatalogTransactionPort } from '../interfaces/catalog.ports';

@Injectable()
export class CatalogAuthorReadService {
  public constructor(
    @Inject(CATALOG_TRANSACTION_PORT) private readonly transactions: CatalogTransactionPort,
  ) {}

  public async list(command: CatalogAuthorListCommand): Promise<CatalogAuthorListOutcome> {
    return this.transactions.runRead({
      execute: async (scope) => {
        if (!(await scope.instructorAuthorization.hasCurrentInstructorRight(command.actorId))) {
          return { kind: 'instructor_required' };
        }
        return { kind: 'list', page: await scope.authorReads.list(command.actorId, command.query) };
      },
    });
  }

  public async findByCourseId(
    command: CatalogAuthorDetailCommand,
  ): Promise<CatalogAuthorDetailReadOutcome> {
    return this.transactions.runRead({
      execute: async (scope) => {
        if (!(await scope.instructorAuthorization.hasCurrentInstructorRight(command.actorId))) {
          return { kind: 'instructor_required' };
        }
        return scope.authorReads.findByCourseId(command.actorId, command.courseId);
      },
    });
  }
}
