import {
  CreateCourseCommand,
  ReplaceInitialCandidateCommand,
} from '../../../application/contracts/catalog-authoring.contracts';
import { CatalogAuthoredSnapshot } from '../../../domain/catalog.types';
import { CreateCourseDto, ReplaceInitialCandidateDto } from '../dto/catalog-authoring.request.dto';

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

  private static toSnapshot(
    body: CreateCourseDto | ReplaceInitialCandidateDto,
  ): CatalogAuthoredSnapshot {
    return {
      title: body.title,
      description: body.description ?? null,
      priceAmount: body.price.amount,
      priceCurrency: body.price.currency,
      lessons: body.lessons.map((lesson) => ({
        title: lesson.title,
        order: lesson.order,
        contentProvenanceId: lesson.contentProvenanceId ?? null,
      })),
    };
  }
}
