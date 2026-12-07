import { DataSource, EntityManager } from 'typeorm';

import { StableLessonMembership } from '../../../application/contracts/stable-lesson-membership.contracts';
import { StableLessonMembershipPort } from '../../../application/interfaces/stable-lesson-membership.port';
import type { ResolveStableLessonMembershipInput } from '../../../application/contracts/stable-lesson-membership.contracts';
import { catalogPostgresSchema } from './catalog-postgres-schema';

/**
 * Reads membership only when the supplied effective revision is the acquired
 * revision or an accepted published MINOR descendant in its immutable lineage.
 */
export class TypeOrmStableLessonMembershipRepository implements StableLessonMembershipPort {
  private readonly entityManager: EntityManager;

  public constructor(source: DataSource | EntityManager) {
    this.entityManager = source instanceof DataSource ? source.manager : source;
  }

  public async resolve(input: ResolveStableLessonMembershipInput): Promise<StableLessonMembership> {
    const schema = catalogPostgresSchema(this.entityManager);
    const rows = (await this.entityManager.query(
      `WITH RECURSIVE effective_lineage AS (
         SELECT revision.id,
                revision.course_id,
                revision.source_revision_id,
                revision.kind,
                revision.lifecycle,
                0 AS depth,
                ARRAY[revision.id]::uuid[] AS ancestry
         FROM ${schema}.catalog_course_revisions revision
         WHERE revision.id = $2
         UNION ALL
         SELECT parent.id,
                parent.course_id,
                parent.source_revision_id,
                parent.kind,
                parent.lifecycle,
                effective_lineage.depth + 1,
                effective_lineage.ancestry || parent.id
         FROM ${schema}.catalog_course_revisions parent
         JOIN effective_lineage ON parent.id = effective_lineage.source_revision_id
         WHERE effective_lineage.id <> $1
           AND parent.course_id = effective_lineage.course_id
           AND NOT parent.id = ANY(effective_lineage.ancestry)
       )
       SELECT EXISTS (
         SELECT 1
         FROM ${schema}.catalog_course_revisions acquired
         JOIN ${schema}.catalog_course_revision_membership_seals acquired_seal
           ON acquired_seal.course_revision_id = acquired.id
         JOIN effective_lineage acquired_node ON acquired_node.id = acquired.id
         JOIN ${schema}.catalog_course_revision_membership_seals effective_seal
           ON effective_seal.course_revision_id = $2
         JOIN ${schema}.catalog_course_revision_lessons lesson
           ON lesson.course_revision_id = $2 AND lesson.stable_lesson_id = $3
         WHERE acquired.id = $1
           AND acquired.lifecycle = 'ACCEPTED'
           AND EXISTS (
             SELECT 1
             FROM ${schema}.catalog_course_publication_history history
             WHERE history.course_id = acquired.course_id
               AND history.published_revision_id = acquired.id
           )
           AND NOT EXISTS (
             SELECT 1
             FROM effective_lineage descendant
             WHERE descendant.depth < acquired_node.depth
               AND (
                 descendant.lifecycle <> 'ACCEPTED'
                 OR descendant.kind <> 'MINOR'
                 OR NOT EXISTS (
                   SELECT 1
                   FROM ${schema}.catalog_course_revision_membership_seals descendant_seal
                   WHERE descendant_seal.course_revision_id = descendant.id
                 )
                 OR NOT EXISTS (
                   SELECT 1
                   FROM ${schema}.catalog_course_publication_history descendant_history
                   WHERE descendant_history.course_id = acquired.course_id
                     AND descendant_history.published_revision_id = descendant.id
                 )
               )
           )
       ) AS "member"`,
      [input.acquiredRevisionId, input.effectiveRevisionId, input.stableLessonId],
    )) as readonly StableLessonMembershipRow[];
    return { member: rows[0]?.member === true };
  }
}

interface StableLessonMembershipRow {
  readonly member: boolean;
}
