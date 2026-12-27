import type { Nullable } from '#shared/types/absence.types';
import type { EntityManager } from 'typeorm';

import type {
  MediaActivateContent,
  MediaLessonKey,
  MediaPresentationPointer,
} from '../../../application/contracts/media-immutable-content.contracts';
import type { MediaPresentationRepository } from '../../../application/interfaces/media-immutable-content.persistence';
import {
  MediaImmutableContentPersistenceMapper,
  type MediaPresentationRow,
} from '../mappers/media-immutable-content.persistence-mapper';
import { mediaPostgresSchema } from '../media-postgres-schema';

export class TypeOrmMediaPresentationRepository implements MediaPresentationRepository {
  private readonly table: string;

  public constructor(private readonly manager: EntityManager) {
    this.table = `${mediaPostgresSchema(manager)}.media_presentation_pointers`;
  }

  /** The transaction lock serializes even a lesson whose first pointer does not exist. */
  public async lock(input: MediaLessonKey): Promise<MediaPresentationPointer> {
    await this.manager.query(
      `SELECT pg_advisory_xact_lock(hashtextextended(
        'media-c3-presentation:' || $1::uuid::text || ':' || $2::uuid::text, 0
      ))`,
      [input.courseId, input.stableLessonId],
    );
    return this.read(input, true);
  }

  public async read(input: MediaLessonKey, lock = false): Promise<MediaPresentationPointer> {
    const [row] = await this.manager.query<MediaPresentationRow[]>(
      `SELECT active_ref, content_version FROM ${this.table}
       WHERE course_id = $1 AND stable_lesson_id = $2 ${lock ? 'FOR UPDATE' : ''}`,
      [input.courseId, input.stableLessonId],
    );
    return row === undefined
      ? { activeRef: null, contentVersion: 0 }
      : MediaImmutableContentPersistenceMapper.toPresentationPointer(row);
  }

  public async compareAndSet(
    input: MediaActivateContent,
  ): Promise<Nullable<MediaPresentationPointer>> {
    const [row] = await this.manager.query<MediaPresentationRow[]>(
      `WITH updated AS (
         UPDATE ${this.table} SET active_ref = $3, content_version = content_version + 1
         WHERE course_id = $1 AND stable_lesson_id = $2
           AND content_version = $4::bigint AND content_version < 9007199254740991
         RETURNING active_ref, content_version
       ), initial AS (
         INSERT INTO ${this.table} (course_id, stable_lesson_id, active_ref, content_version)
         SELECT $1::uuid, $2::uuid, $3::uuid, 1
         WHERE $4::bigint = 0 AND NOT EXISTS (SELECT 1 FROM updated)
         ON CONFLICT (course_id, stable_lesson_id) DO NOTHING
         RETURNING active_ref, content_version
       )
       SELECT * FROM updated UNION ALL SELECT * FROM initial`,
      [
        input.association.courseId,
        input.association.stableLessonId,
        input.contentRef,
        input.expectedContentVersion,
      ],
    );
    return row === undefined
      ? null
      : MediaImmutableContentPersistenceMapper.toPresentationPointer(row);
  }
}
