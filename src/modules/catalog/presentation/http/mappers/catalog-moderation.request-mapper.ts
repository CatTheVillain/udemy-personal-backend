import {
  PublishInitialRevisionCommand,
  ReviewInitialRevisionCommand,
  SubmitInitialRevisionCommand,
} from '../../../application/contracts/catalog-authoring.contracts';
import { CatalogReviewClassification, CatalogReviewDecision } from '../../../domain/catalog.types';
import type { Nullable, Optional } from '#shared/types/absence.types';
import {
  PublishCourseRevisionDto,
  ReviewCourseRevisionDto,
} from '../dto/catalog-moderation.request.dto';

const REVIEW_CLASSIFICATIONS: readonly CatalogReviewClassification[] = [
  'MINOR',
  'ADDITIVE',
  'SUBSTANTIAL',
];

export class CatalogModerationRequestMapper {
  public static toSubmitCommand(
    actorId: string,
    courseId: string,
    revisionId: string,
    body: unknown,
  ): SubmitInitialRevisionCommand {
    assertEmptyJsonObject(body);
    return { actorId, courseId, revisionId };
  }

  public static toReviewCommand(
    actorId: string,
    courseId: string,
    revisionId: string,
    body: ReviewCourseRevisionDto,
  ): ReviewInitialRevisionCommand {
    const decision: CatalogReviewDecision = body.decision === 'ACCEPT' ? 'ACCEPT' : 'RETURN';
    return {
      actorId,
      courseId,
      revisionId,
      decision,
      resolvedClassification:
        decision === 'ACCEPT' ? this.resolveClassification(body.resolvedClassification) : null,
      reason: body.reason ?? null,
    };
  }

  public static toPublishCommand(
    actorId: string,
    courseId: string,
    revisionId: string,
    body: PublishCourseRevisionDto,
  ): PublishInitialRevisionCommand {
    return { actorId, courseId, revisionId, expectedCourseVersion: body.expectedCourseVersion };
  }

  private static resolveClassification(
    value: Optional<Nullable<string>>,
  ): CatalogReviewClassification {
    return value !== undefined && value !== null && isReviewClassification(value)
      ? value
      : 'SUBSTANTIAL';
  }
}

function isReviewClassification(value: string): value is CatalogReviewClassification {
  return REVIEW_CLASSIFICATIONS.some((classification) => classification === value);
}
import { BadRequestException } from '@nestjs/common';

/** The submit command accepts exactly an empty JSON object and no server-owned fields. */
function assertEmptyJsonObject(value: unknown): void {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).length !== 0
  ) {
    throw new BadRequestException('Submit course revision requires an empty JSON object.');
  }
}
