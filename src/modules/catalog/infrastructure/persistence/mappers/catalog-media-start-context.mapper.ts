import { isMediaLessonAssociation } from '../../../../media/application/contracts/media-immutable-content.validation';
import type { MediaContentKind } from '../../../../media/application/contracts/media-source.contracts';
import type {
  CatalogMediaStartAdmittedFacts,
  CatalogMediaStartContextDecision,
} from '../../../application/contracts/catalog-media-start-context.contracts';
import type { CourseRevisionLessonEntity } from '../entities/course-revision-lesson.entity';
import type { CourseEntity } from '../entities/course.entity';

export class CatalogMediaStartContextMapper {
  public static toDecision(
    course: CourseEntity,
    membership: CourseRevisionLessonEntity,
    requestedKind: MediaContentKind,
  ): CatalogMediaStartContextDecision {
    const { mediaSourceKind, contentProvenanceId } = membership;
    if (contentProvenanceId === null || mediaSourceKind !== requestedKind)
      return { kind: 'DENIED' };

    const facts: CatalogMediaStartAdmittedFacts = {
      ownerId: course.ownerId,
      courseId: course.id,
      courseRevisionId: membership.courseRevisionId,
      stableLessonId: membership.stableLessonId,
      contentProvenanceId,
      contentKind: mediaSourceKind,
    };
    return isMediaLessonAssociation(facts) ? { kind: 'ALLOWED', facts } : { kind: 'DENIED' };
  }
}
