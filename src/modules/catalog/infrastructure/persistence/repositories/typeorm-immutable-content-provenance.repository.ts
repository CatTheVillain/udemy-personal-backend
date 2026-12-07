import { DataSource, EntityManager } from 'typeorm';

import {
  ImmutableContentProvenance,
  ResolveImmutableContentProvenanceInput,
} from '../../../application/contracts/immutable-content-provenance.contracts';
import { ImmutableContentProvenancePort } from '../../../application/interfaces/immutable-content-provenance.port';
import type { Nullable } from '#shared/types/absence.types';
import { catalogPostgresSchema } from './catalog-postgres-schema';

/** Reads only the opaque provenance value stored with an immutable revision lesson. */
export class TypeOrmImmutableContentProvenanceRepository implements ImmutableContentProvenancePort {
  private readonly entityManager: EntityManager;

  public constructor(source: DataSource | EntityManager) {
    this.entityManager = source instanceof DataSource ? source.manager : source;
  }

  public async resolve(
    input: ResolveImmutableContentProvenanceInput,
  ): Promise<ImmutableContentProvenance> {
    const schema = catalogPostgresSchema(this.entityManager);
    const rows = (await this.entityManager.query(
      `SELECT lesson.content_provenance_id AS "contentProvenanceId"
       FROM ${schema}.catalog_course_revisions revision
       INNER JOIN ${schema}.catalog_course_revision_membership_seals seal
         ON seal.course_revision_id = revision.id
       INNER JOIN ${schema}.catalog_course_revision_lessons lesson
         ON lesson.course_revision_id = revision.id AND lesson.stable_lesson_id = $2
       WHERE revision.id = $1`,
      [input.revisionId, input.stableLessonId],
    )) as readonly ImmutableContentProvenanceRow[];
    return { contentProvenanceId: rows[0]?.contentProvenanceId ?? null };
  }
}

interface ImmutableContentProvenanceRow {
  readonly contentProvenanceId: Nullable<string>;
}
