import type { SanitizedMarkdown } from '../../../media/domain/media-markdown';
import type { LearningContentKind } from '../../domain/learning.types';
import type { LearningMediaAccessDenial } from '../contracts/learning-media-access.contracts';

export const LEARNING_PROTECTED_LESSON_DELIVERY_PORT = Symbol(
  'LearningProtectedLessonDeliveryPort',
);

export interface ProtectedLessonDeliveryInput {
  readonly actorId: string;
  readonly enrollmentTarget: string;
  readonly stableLessonId: string;
}

export interface ProtectedLessonDeliveryDescriptor {
  readonly enrollmentTarget: string;
  readonly courseId: string;
  readonly acquiredCourseRevisionId: string;
  readonly authorizedContentRevisionId: string;
  readonly stableLessonId: string;
  readonly contentProvenanceId: string;
  readonly contentRef: string;
  readonly contentKind: LearningContentKind;
  readonly lessonContentVersion: number;
  readonly media:
    | { readonly kind: 'READY_TEXT'; readonly document: SanitizedMarkdown }
    | {
        readonly kind: 'READY_FILE';
        readonly generationId: string;
        readonly receiptId: string;
        readonly objectIdentity: string;
        readonly sha256: string;
        readonly byteLength: number;
      };
}

export type LearningProtectedLessonDeliveryResult =
  | { readonly kind: 'ADMITTED'; readonly descriptor: ProtectedLessonDeliveryDescriptor }
  | { readonly kind: 'DENIED'; readonly denial: LearningMediaAccessDenial }
  | { readonly kind: 'CONTENT_NOT_AVAILABLE' }
  | { readonly kind: 'UNAVAILABLE' };

/** Admits one authenticated learner request and yields a post-commit immutable descriptor. */
export interface LearningProtectedLessonDeliveryPort {
  admit(input: ProtectedLessonDeliveryInput): Promise<LearningProtectedLessonDeliveryResult>;
}
