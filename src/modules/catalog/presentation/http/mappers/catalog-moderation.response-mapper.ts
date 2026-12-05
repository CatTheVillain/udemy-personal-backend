import {
  CoursePublication,
  PublicVisibility,
  RevisionLifecycle,
} from '../../../domain/catalog.types';
import {
  PublicationDto,
  PublicVisibilityDto,
  RevisionLifecycleDto,
  RollbackDto,
} from '../dto/catalog-moderation.response.dto';

export class CatalogModerationResponseMapper {
  public static toLifecycleDto(revision: RevisionLifecycle): RevisionLifecycleDto {
    return new RevisionLifecycleDto(
      revision.courseId,
      revision.revisionId,
      revision.lifecycle,
      revision.courseVersion,
      revision.submittedAt?.toISOString() ?? null,
      revision.reviewedAt?.toISOString() ?? null,
      revision.resolvedClassification,
    );
  }

  public static toPublicationDto(publication: CoursePublication): PublicationDto {
    return new PublicationDto(
      publication.courseId,
      publication.publishedRevisionId,
      publication.courseVersion,
      publication.publishedAt.toISOString(),
    );
  }

  public static toRollbackDto(publication: CoursePublication): RollbackDto {
    return new RollbackDto(
      publication.courseId,
      publication.publishedRevisionId,
      publication.courseVersion,
      publication.publishedAt.toISOString(),
    );
  }

  public static toPublicVisibilityDto(visibility: PublicVisibility): PublicVisibilityDto {
    return new PublicVisibilityDto(
      visibility.courseId,
      visibility.courseVersion,
      visibility.listingState,
      visibility.restrictionScope,
      visibility.action,
    );
  }
}
