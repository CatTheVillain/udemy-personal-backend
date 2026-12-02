import { Inject, Injectable } from '@nestjs/common';

import { CATALOG_TRANSACTION_PORT, CatalogTransactionPort } from '../interfaces/catalog.ports';
import {
  CreateCourseCommand,
  CreateCourseOutcome,
  ReplaceInitialCandidateCommand,
  ReplaceInitialCandidateOutcome,
} from '../contracts/catalog-authoring.contracts';

@Injectable()
export class CatalogAuthoringService {
  public constructor(
    @Inject(CATALOG_TRANSACTION_PORT) private readonly transactions: CatalogTransactionPort,
  ) {}

  public async create(command: CreateCourseCommand): Promise<CreateCourseOutcome> {
    return this.transactions.run({
      execute: async (scope) => {
        if (!(await scope.instructorAuthorization.hasInstructorRight(command.actorId))) {
          return { kind: 'instructor_required' };
        }
        return { kind: 'created', course: await scope.authoring.createInitial(command) };
      },
    });
  }

  public async replace(
    command: ReplaceInitialCandidateCommand,
  ): Promise<ReplaceInitialCandidateOutcome> {
    return this.transactions.run({
      execute: async (scope) => {
        if (!(await scope.instructorAuthorization.hasInstructorRight(command.actorId))) {
          return { kind: 'instructor_required' };
        }
        return scope.authoring.replaceInitial(command);
      },
    });
  }
}
