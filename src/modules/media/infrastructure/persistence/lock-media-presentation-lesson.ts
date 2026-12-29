import type { EntityManager } from 'typeorm';

import type { MediaLessonKey } from '../../application/contracts/media-immutable-content.contracts';

/** Serializes work even when the lesson does not have a presentation pointer row yet. */
export async function lockMediaPresentationLesson(
  manager: EntityManager,
  input: MediaLessonKey,
): Promise<void> {
  await manager.query(
    `SELECT pg_advisory_xact_lock(hashtextextended(
      'media-c3-presentation:' || $1::uuid::text || ':' || $2::uuid::text, 0
    ))`,
    [input.courseId, input.stableLessonId],
  );
}
