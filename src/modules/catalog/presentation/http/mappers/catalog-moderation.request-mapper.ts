import {
  PublishInitialRevisionCommand,
  ChangePublicVisibilityCommand,
  ReviewInitialRevisionCommand,
  SubmitInitialRevisionCommand,
  RollbackMinorCorrectionCommand,
} from '../../../application/contracts/catalog-authoring.contracts';
import {
  CatalogReviewClassification,
  CatalogReviewDecision,
  CatalogRestrictionReason,
  CatalogVisibilityAction,
} from '../../../domain/catalog.types';
import type { Nullable, Optional } from '#shared/types/absence.types';
import {
  PublishCourseRevisionDto,
  ChangePublicVisibilityDto,
  ReviewCourseRevisionDto,
  RollbackMinorCorrectionDto,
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

  public static toRollbackCommand(
    actorId: string,
    courseId: string,
    revisionId: string,
    body: RollbackMinorCorrectionDto,
  ): RollbackMinorCorrectionCommand {
    return {
      actorId,
      courseId,
      revisionId,
      expectedCourseVersion: body.expectedCourseVersion,
      reason: body.reason ?? null,
    };
  }

  public static toChangeVisibilityCommand(
    actorId: string,
    courseId: string,
    body: ChangePublicVisibilityDto,
  ): ChangePublicVisibilityCommand {
    const action = toVisibilityAction(body.action);
    assertVisibilityPayloadShape(action, body);
    return {
      actorId,
      courseId,
      action,
      expectedCourseVersion: body.expectedCourseVersion,
      restrictionReason: toRestrictionReason(body.reason ?? null),
      affectedStableLessonIds: normalizeStableLessonIds(body.affectedStableLessonIds),
    };
  }

  private static resolveClassification(
    value: Optional<Nullable<string>>,
  ): CatalogReviewClassification {
    return value !== undefined && value !== null && isReviewClassification(value)
      ? value
      : 'SUBSTANTIAL';
  }
}

function assertVisibilityPayloadShape(
  action: CatalogVisibilityAction,
  body: ChangePublicVisibilityDto,
): void {
  const reasonSupplied = body.reason !== undefined;
  const affectedStableLessonIdsSupplied = body.affectedStableLessonIds !== undefined;
  if (affectedStableLessonIdsSupplied && !Array.isArray(body.affectedStableLessonIds)) {
    throw new BadRequestException('Visibility affected lesson identities must be an array.');
  }
  switch (action) {
    case 'RESTRICT_WHOLE_COURSE':
      if (body.reason === undefined || body.reason === null || affectedStableLessonIdsSupplied) {
        throw new BadRequestException('Visibility action payload has incompatible fields.');
      }
      return;
    case 'RESTRICT_AFFECTED_LESSONS':
      if (body.reason === undefined || body.reason === null || !affectedStableLessonIdsSupplied) {
        throw new BadRequestException('Visibility action payload has incompatible fields.');
      }
      return;
    case 'UNLIST':
    case 'RELIST':
    case 'RESTORE_RESTRICTION':
      if (reasonSupplied || affectedStableLessonIdsSupplied) {
        throw new BadRequestException('Visibility action payload has incompatible fields.');
      }
      return;
  }
}

function normalizeStableLessonIds(value: Optional<readonly string[]>): readonly string[] {
  return value === undefined ? [] : value.map((stableLessonId) => stableLessonId.toLowerCase());
}

function toVisibilityAction(value: string): CatalogVisibilityAction {
  switch (value) {
    case 'UNLIST':
    case 'RELIST':
    case 'RESTRICT_WHOLE_COURSE':
    case 'RESTRICT_AFFECTED_LESSONS':
    case 'RESTORE_RESTRICTION':
      return value;
    default:
      throw new BadRequestException('Unknown visibility action.');
  }
}

function toRestrictionReason(value: Nullable<string>): Nullable<CatalogRestrictionReason> {
  if (value === null) return null;
  if (value === 'SIGNIFICANT_ERROR' || value === 'DANGEROUS_OR_RIGHTS') return value;
  throw new BadRequestException('Unknown visibility restriction reason.');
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
