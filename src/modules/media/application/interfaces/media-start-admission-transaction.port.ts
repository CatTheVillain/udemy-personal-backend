import type { CatalogMediaStartContextReader } from '../../../catalog/application/contracts/catalog-media-start-context.contracts';
import type {
  MediaAdmittedContentReservation,
  MediaAdmittedLesson,
  MediaLessonKey,
} from '../contracts/media-immutable-content.contracts';
import type { StartInstructorLessonContentResult } from '../contracts/media-start-admission.contracts';

export interface MediaStartAdmissionScope {
  readonly catalog: CatalogMediaStartContextReader;
  lockLesson(key: MediaLessonKey): Promise<void>;
  hasCurrentInstructorGrant(actorId: string): Promise<boolean>;
  reservationFor(lesson: MediaAdmittedLesson): MediaAdmittedContentReservation;
}

export type MediaStartAdmissionWork = (
  scope: MediaStartAdmissionScope,
) => Promise<StartInstructorLessonContentResult>;

export interface MediaStartAdmissionTransactionPort {
  /** Returns the callback result after commit and rejects on transaction failure. */
  run(work: MediaStartAdmissionWork): Promise<StartInstructorLessonContentResult>;
}
