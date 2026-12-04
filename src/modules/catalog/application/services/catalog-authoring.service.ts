import { Inject, Injectable } from '@nestjs/common';

import { CATALOG_TRANSACTION_PORT, CatalogTransactionPort } from '../interfaces/catalog.ports';
import {
  CreateCourseCommand,
  ChangePublicVisibilityCommand,
  ChangePublicVisibilityOutcome,
  CreateCourseOutcome,
  PublishInitialRevisionCommand,
  PublishInitialRevisionOutcome,
  ReplaceInitialCandidateCommand,
  ReplaceInitialCandidateOutcome,
  ReviewInitialRevisionCommand,
  ReviewInitialRevisionOutcome,
  SubmitInitialRevisionCommand,
  SubmitInitialRevisionOutcome,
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

  public async submit(
    command: SubmitInitialRevisionCommand,
  ): Promise<SubmitInitialRevisionOutcome> {
    return this.transactions.run({
      execute: async (scope) => {
        if (!(await scope.instructorAuthorization.hasInstructorRight(command.actorId))) {
          return { kind: 'instructor_required' };
        }
        return scope.authoring.submitInitial(command);
      },
    });
  }

  public async review(
    command: ReviewInitialRevisionCommand,
  ): Promise<ReviewInitialRevisionOutcome> {
    return this.transactions.run({
      execute: async (scope) => {
        if (
          !(await scope.contentModeratorAuthorization.hasContentModeratorRight(command.actorId))
        ) {
          return { kind: 'content_moderator_required' };
        }
        return scope.authoring.reviewInitial(command);
      },
    });
  }

  public async publish(
    command: PublishInitialRevisionCommand,
  ): Promise<PublishInitialRevisionOutcome> {
    return this.transactions.run({
      execute: async (scope) => {
        if (
          !(await scope.contentModeratorAuthorization.hasContentModeratorRight(command.actorId))
        ) {
          return { kind: 'content_moderator_required' };
        }
        return scope.authoring.publishInitial(command);
      },
    });
  }

  public async changePublicVisibility(
    command: ChangePublicVisibilityCommand,
  ): Promise<ChangePublicVisibilityOutcome> {
    return this.transactions.run({
      execute: async (scope) => {
        if (
          !(await scope.contentModeratorAuthorization.hasContentModeratorRight(command.actorId))
        ) {
          return { kind: 'content_moderator_required' };
        }
        return scope.publicVisibility.change(command);
      },
    });
  }
}
