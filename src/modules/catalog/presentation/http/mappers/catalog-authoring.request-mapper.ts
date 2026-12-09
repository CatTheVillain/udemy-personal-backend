import {
  CatalogAuthoringSnapshotInput,
  CatalogLaterAuthoringSnapshotInput,
  CreateCourseCommand,
  ReplaceInitialCandidateCommand,
  RequestLaterRevisionCommand,
} from '../../../application/contracts/catalog-authoring.contracts';
import {
  CreateCourseDto,
  ReplaceInitialCandidateDto,
  RequestLaterRevisionDto,
} from '../dto/catalog-authoring.request.dto';

export class CatalogAuthoringRequestMapper {
  public static toCreateCommand(actorId: string, body: CreateCourseDto): CreateCourseCommand {
    return { actorId, snapshot: this.toSnapshot(body) };
  }

  public static toReplaceCommand(
    actorId: string,
    courseId: string,
    revisionId: string,
    body: ReplaceInitialCandidateDto,
  ): ReplaceInitialCandidateCommand {
    return { actorId, courseId, revisionId, snapshot: this.toSnapshot(body) };
  }

  public static toRequestLaterCommand(
    actorId: string,
    courseId: string,
    body: RequestLaterRevisionDto,
  ): RequestLaterRevisionCommand {
    return {
      actorId,
      courseId,
      basePublishedRevisionId: body.basePublishedRevisionId.toLowerCase(),
      snapshot: this.toLaterSnapshot(body),
    };
  }

  private static toSnapshot(
    body: CreateCourseDto | ReplaceInitialCandidateDto | RequestLaterRevisionDto,
  ): CatalogAuthoringSnapshotInput {
    return {
      title: body.title,
      description: body.description ?? null,
      priceAmount: body.price.amount,
      priceCurrency: body.price.currency,
      lessons: body.lessons.map((lesson) => ({
        title: lesson.title,
        order: lesson.order,
        contentProvenanceId: lesson.contentProvenanceId ?? null,
        ...(lesson.mediaSource === undefined ? {} : { mediaSource: lesson.mediaSource }),
      })),
    };
  }

  private static toLaterSnapshot(
    body: RequestLaterRevisionDto,
  ): CatalogLaterAuthoringSnapshotInput {
    return {
      title: body.title,
      description: body.description ?? null,
      priceAmount: body.price.amount,
      priceCurrency: body.price.currency,
      lessons: body.lessons.map((lesson) => ({
        stableLessonId: lesson.stableLessonId?.toLowerCase(),
        title: lesson.title,
        order: lesson.order,
        contentProvenanceId: lesson.contentProvenanceId ?? null,
        ...(lesson.mediaSource === undefined ? {} : { mediaSource: lesson.mediaSource }),
      })),
    };
  }
}
