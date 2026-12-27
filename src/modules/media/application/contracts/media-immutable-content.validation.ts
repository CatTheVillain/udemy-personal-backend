import { isUuid } from '#shared/validation/uuid.validation';

import type {
  MediaAdmittedLesson,
  MediaLessonAssociation,
} from './media-immutable-content.contracts';
import type { MediaContentKind } from './media-source.contracts';

const IDEMPOTENCY_KEY = /^[a-zA-Z0-9_-]{1,128}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const UNREPRESENTABLE_PROVENANCE = /[\u0000\uD800-\uDFFF]/u;

export function isMediaReservationKey(value: unknown): value is string {
  return typeof value === 'string' && IDEMPOTENCY_KEY.test(value);
}
export function isMediaSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256.test(value);
}
export function isMediaContentVersion(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}
export function isMediaContentKind(value: unknown): value is MediaContentKind {
  return value === 'TEXT' || value === 'VIDEO' || value === 'PDF';
}
export function isMediaLessonAssociation(input: MediaLessonAssociation): boolean {
  return (
    isUuid(input.courseId) &&
    isUuid(input.courseRevisionId) &&
    isUuid(input.stableLessonId) &&
    typeof input.contentProvenanceId === 'string' &&
    input.contentProvenanceId.length > 0 &&
    input.contentProvenanceId.length <= 512 &&
    !UNREPRESENTABLE_PROVENANCE.test(input.contentProvenanceId)
  );
}
export function isMediaAdmittedLesson(input: MediaAdmittedLesson): boolean {
  return (
    isUuid(input.actorId) &&
    isUuid(input.ownerId) &&
    isMediaContentKind(input.contentKind) &&
    isMediaLessonAssociation(input.association)
  );
}
