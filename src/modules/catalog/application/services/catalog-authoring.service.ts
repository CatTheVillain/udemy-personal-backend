import { Inject, Injectable } from '@nestjs/common';

import { prepareMediaDeclarations } from '../../../media/application/services/prepare-media-declarations';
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
  RequestLaterRevisionCommand,
  RequestLaterRevisionOutcome,
  SubmitLaterRevisionCommand,
  SubmitLaterRevisionOutcome,
  ReviewLaterRevisionCommand,
  ReviewLaterRevisionOutcome,
  PublishLaterRevisionCommand,
  PublishLaterRevisionOutcome,
  RollbackMinorCorrectionCommand,
  RollbackMinorCorrectionOutcome,
} from '../contracts/catalog-authoring.contracts';

@Injectable()
export class CatalogAuthoringService {
  public constructor(
    @Inject(CATALOG_TRANSACTION_PORT) private readonly transactions: CatalogTransactionPort,
  ) {}

  public async create(command: CreateCourseCommand): Promise<CreateCourseOutcome> {
    const media = prepareMediaDeclarations(command.snapshot.lessons);
    if (media.kind === 'invalid') return { kind: 'media_source_invalid' };
    return this.transactions.run({
      execute: async (scope) => {
        if (!(await scope.instructorAuthorization.hasInstructorRight(command.actorId))) {
          return { kind: 'instructor_required' };
        }
        return {
          kind: 'created',
          course: await scope.authoring.createInitial(command, media.sources),
        };
      },
    });
  }

  public async replace(
    command: ReplaceInitialCandidateCommand,
  ): Promise<ReplaceInitialCandidateOutcome> {
    const media = prepareMediaDeclarations(command.snapshot.lessons);
    if (media.kind === 'invalid') return { kind: 'media_source_invalid' };
    return this.transactions.run({
      execute: async (scope) => {
        if (!(await scope.instructorAuthorization.hasInstructorRight(command.actorId))) {
          return { kind: 'instructor_required' };
        }
        return scope.authoring.replaceInitial(command, media.sources);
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

  public async requestLater(
    command: RequestLaterRevisionCommand,
  ): Promise<RequestLaterRevisionOutcome> {
    const media = prepareMediaDeclarations(command.snapshot.lessons);
    if (media.kind === 'invalid') return { kind: 'media_source_invalid' };
    return this.transactions.run({
      execute: async (scope) => {
        if (!(await scope.instructorAuthorization.hasInstructorRight(command.actorId))) {
          return { kind: 'instructor_required' };
        }
        return scope.authoring.requestLater(command, media.sources);
      },
    });
  }

  public async submitLater(
    command: SubmitLaterRevisionCommand,
  ): Promise<SubmitLaterRevisionOutcome> {
    return this.transactions.run({
      execute: async (scope) => {
        if (!(await scope.instructorAuthorization.hasInstructorRight(command.actorId))) {
          return { kind: 'instructor_required' };
        }
        return scope.authoring.submitLater(command);
      },
    });
  }

  public async reviewLater(
    command: ReviewLaterRevisionCommand,
  ): Promise<ReviewLaterRevisionOutcome> {
    return this.transactions.run({
      execute: async (scope) => {
        if (
          !(await scope.contentModeratorAuthorization.hasContentModeratorRight(command.actorId))
        ) {
          return { kind: 'content_moderator_required' };
        }
        return scope.authoring.reviewLater(command);
      },
    });
  }

  public async publishLater(
    command: PublishLaterRevisionCommand,
  ): Promise<PublishLaterRevisionOutcome> {
    return this.transactions.run({
      execute: async (scope) => {
        if (
          !(await scope.contentModeratorAuthorization.hasContentModeratorRight(command.actorId))
        ) {
          return { kind: 'content_moderator_required' };
        }
        return scope.authoring.publishLater(command);
      },
    });
  }

  public async rollbackMinor(
    command: RollbackMinorCorrectionCommand,
  ): Promise<RollbackMinorCorrectionOutcome> {
    return this.transactions.run({
      execute: async (scope) => {
        if (
          !(await scope.contentModeratorAuthorization.hasContentModeratorRight(command.actorId))
        ) {
          return { kind: 'content_moderator_required' };
        }
        return scope.authoring.rollbackMinor(command);
      },
    });
  }
}
