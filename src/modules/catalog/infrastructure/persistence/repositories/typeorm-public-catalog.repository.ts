import { DataSource, EntityManager, SelectQueryBuilder } from 'typeorm';
import { paginate } from 'nestjs-paginate';

import {
  PublicCatalogItem,
  PublicCatalogListQuery,
  PublicCatalogPage,
} from '../../../application/contracts/catalog-public-read.contracts';
import { CatalogPublicReadPort } from '../../../application/interfaces/catalog-public-read.port';
import { CoursePublicationHistoryEntity } from '../entities/course-publication-history.entity';
import {
  PublicCatalogCourseRow,
  PublicCatalogLessonRow,
  PublicCatalogPersistenceMapper,
} from '../mappers/public-catalog.persistence-mapper';
import type { Nullable } from '#shared/types/absence.types';

const PRIVATE_SORT = [
  ['publishedAt', 'DESC'],
  ['courseId', 'DESC'],
] as const;

export class TypeOrmPublicCatalogRepository implements CatalogPublicReadPort {
  public constructor(private readonly dataSource: DataSource) {}

  public async findByCourseId(courseId: string): Promise<Nullable<PublicCatalogItem>> {
    return this.inSnapshot(async (manager) => {
      const history = await this.eligible(manager)
        .andWhere('history.course_id = :courseId', { courseId })
        .getOne();
      if (history === null) return null;
      const items = await this.project(manager, [history.id]);
      return items[0] ?? null;
    });
  }

  public async list(query: PublicCatalogListQuery): Promise<PublicCatalogPage> {
    return this.inSnapshot(async (manager) => {
      const eligible = this.withFilters(this.eligible(manager), query);
      const offset = (BigInt(query.page) - 1n) * BigInt(query.limit);
      if (offset > BigInt(Number.MAX_SAFE_INTEGER)) {
        const totalItems = await eligible.clone().getCount();
        if (offset >= BigInt(totalItems)) return { items: [], totalItems };
        throw new Error('Catalog page offset is unsupported by the configured pagination adapter.');
      }

      const page = await paginate(
        {
          page: query.page,
          limit: query.limit,
          path: '/api/v1/catalog',
          sortBy: PRIVATE_SORT.map(([column, direction]) => [column, direction]),
        },
        eligible,
        {
          sortableColumns: ['publishedAt', 'courseId'],
          defaultSortBy: PRIVATE_SORT.map(([column, direction]) => [column, direction]),
          defaultLimit: 20,
          maxLimit: 50,
          searchableColumns: [],
        },
      );
      const items = await this.project(
        manager,
        page.data.map((history) => history.id),
      );
      const byCourseId = new Map(items.map((item) => [item.courseId, item]));
      const ordered = page.data
        .map((history) => byCourseId.get(history.courseId))
        .filter((item): item is PublicCatalogItem => item !== undefined);
      return { items: ordered, totalItems: page.meta.totalItems ?? 0 };
    });
  }

  private async inSnapshot<Result>(
    work: (manager: EntityManager) => Promise<Result>,
  ): Promise<Result> {
    const queryRunner = this.dataSource.createQueryRunner();
    try {
      await queryRunner.connect();
      await queryRunner.startTransaction('REPEATABLE READ');
      const result = await work(queryRunner.manager);
      await queryRunner.commitTransaction();
      return result;
    } catch (error) {
      if (queryRunner.isTransactionActive) await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  private eligible(manager: EntityManager): SelectQueryBuilder<CoursePublicationHistoryEntity> {
    const affected = this.table('catalog_course_public_visibility_event_affected_lessons');
    const lessons = this.table('catalog_course_revision_lessons');
    const seals = this.table('catalog_course_revision_membership_seals');
    const histories = this.table('catalog_course_publication_history');
    const revisions = this.table('catalog_course_revisions');
    const events = this.table('catalog_course_public_visibility_events');
    const visibilityProvenance = `(
      (visibility.source_kind = 'INITIAL_MARKER'
        AND visibility.marker_history_id IS NOT NULL
        AND visibility.current_event_id IS NULL
        AND visibility.restriction_scope = 'NONE'
        AND visibility.restriction_reason = 'NONE'
        AND EXISTS (
          SELECT 1 FROM ${histories} marker
          WHERE marker.id = visibility.marker_history_id
            AND marker.course_id = course.id
            AND marker.id = listing.publication_history_id
            AND marker.transition_kind = 'FIRST_PUBLICATION'
            AND marker.previous_published_revision_id IS NULL
            AND marker.course_version <= visibility.course_version
            AND NOT EXISTS (
              SELECT 1 FROM ${events} marker_event WHERE marker_event.course_id = course.id
            )
        ))
      OR
      (visibility.source_kind = 'MODERATION_EVENT'
        AND visibility.marker_history_id IS NULL
        AND event.id IS NOT NULL
        AND event.resulting_course_version <= visibility.course_version
        AND event.resulting_course_version <= course.course_version
        AND event.expected_course_version = event.resulting_course_version - 1
        AND event.after_listing_state = visibility.listing_state
        AND event.after_listing_reason = visibility.listing_reason
        AND event.after_restriction_scope = visibility.restriction_scope
        AND event.after_restriction_reason = visibility.restriction_reason
        AND (SELECT count(*) FROM ${affected} current_affected WHERE current_affected.event_id = event.id) = event.affected_lesson_count
        AND NOT EXISTS (
          SELECT 1
          FROM ${affected} unknown_affected
          WHERE NOT EXISTS (
            SELECT 1 FROM ${lessons} known_member
            INNER JOIN ${revisions} known_revision
              ON known_revision.id = known_member.course_revision_id
             AND known_revision.course_id = course.id
            INNER JOIN ${seals} known_seal
              ON known_seal.course_revision_id = known_revision.id
            WHERE known_member.stable_lesson_id = unknown_affected.stable_lesson_id
          )
            AND unknown_affected.event_id = event.id
        )
        AND event.id = (
          SELECT latest_event.id
          FROM ${events} latest_event
          WHERE latest_event.course_id = course.id
          ORDER BY latest_event.resulting_course_version DESC
          LIMIT 1
        )
      )
    )`;
    return manager
      .getRepository(CoursePublicationHistoryEntity)
      .createQueryBuilder('history')
      .innerJoin(
        'catalog_courses',
        'course',
        `course.id = history.course_id
         AND course.current_published_revision_id = history.published_revision_id
         AND history.course_version <= course.course_version
         AND history.course_version = (
           SELECT max(current_selection.course_version)
           FROM ${histories} current_selection
           WHERE current_selection.course_id = course.id
         )`,
      )
      .innerJoin(
        'catalog_course_revisions',
        'revision',
        "revision.id = history.published_revision_id AND revision.course_id = course.id AND revision.kind IN ('INITIAL','MINOR','ADDITIVE','SUBSTANTIAL') AND revision.lifecycle = 'ACCEPTED'",
      )
      .innerJoin('catalog_course_public_listings', 'listing', 'listing.course_id = course.id')
      .innerJoin(
        'catalog_course_public_visibility_states',
        'visibility',
        'visibility.course_id = course.id AND visibility.course_version = course.course_version',
      )
      .leftJoin(
        'catalog_course_public_visibility_events',
        'event',
        'event.id = visibility.current_event_id AND event.course_id = course.id',
      )
      .where("visibility.listing_state = 'LISTED'")
      .andWhere("visibility.restriction_scope <> 'WHOLE_COURSE'")
      .andWhere(visibilityProvenance)
      .andWhere(`EXISTS (SELECT 1 FROM ${seals} seal WHERE seal.course_revision_id = revision.id)`);
  }

  private withFilters(
    queryBuilder: SelectQueryBuilder<CoursePublicationHistoryEntity>,
    query: PublicCatalogListQuery,
  ): SelectQueryBuilder<CoursePublicationHistoryEntity> {
    if (query.priceMin !== null)
      queryBuilder.andWhere('revision.price_amount >= :priceMin', { priceMin: query.priceMin });
    if (query.priceMax !== null)
      queryBuilder.andWhere('revision.price_amount <= :priceMax', { priceMax: query.priceMax });
    if (query.currency !== null)
      queryBuilder.andWhere('revision.price_currency = :currency', { currency: query.currency });
    if (query.search !== null) {
      if (query.search.includes('\u0000')) {
        queryBuilder.andWhere('1 = 0');
        return queryBuilder;
      }
      queryBuilder.andWhere("revision.title ILIKE '%' || :search || '%' ESCAPE '!'", {
        search: escapeLike(query.search),
      });
    }
    return queryBuilder;
  }

  private async project(
    manager: EntityManager,
    historyIds: readonly string[],
  ): Promise<PublicCatalogItem[]> {
    if (historyIds.length === 0) return [];
    const courseRows = await manager
      .getRepository(CoursePublicationHistoryEntity)
      .createQueryBuilder('history')
      .innerJoin(
        'catalog_course_revisions',
        'revision',
        'revision.id = history.published_revision_id',
      )
      .select('history.course_id', 'courseId')
      .addSelect('revision.title', 'title')
      .addSelect('revision.price_amount', 'priceAmount')
      .addSelect('revision.price_currency', 'priceCurrency')
      .addSelect('history.published_at', 'publishedAt')
      .where('history.id IN (:...historyIds)', { historyIds })
      .getRawMany<PublicCatalogCourseRow>();
    const courseIds = courseRows.map((row) => row.courseId);
    const lessonRows = await manager
      .createQueryBuilder()
      .from('catalog_course_revision_lessons', 'lesson')
      .innerJoin(
        'catalog_course_publication_history',
        'history',
        'history.published_revision_id = lesson.course_revision_id',
      )
      .innerJoin(
        'catalog_course_public_visibility_states',
        'visibility',
        'visibility.course_id = history.course_id',
      )
      .leftJoin(
        'catalog_course_public_visibility_event_affected_lessons',
        'affected',
        "affected.event_id = visibility.current_event_id AND affected.stable_lesson_id = lesson.stable_lesson_id AND visibility.restriction_scope = 'AFFECTED_LESSONS'",
      )
      .select('history.course_id', 'courseId')
      .addSelect('lesson.title', 'title')
      .addSelect('lesson.lesson_order', 'order')
      .where('history.id IN (:...historyIds)', { historyIds })
      .andWhere('affected.stable_lesson_id IS NULL')
      .orderBy('lesson.lesson_order', 'ASC')
      .addOrderBy('lesson.stable_lesson_id', 'ASC')
      .getRawMany<PublicCatalogLessonRow>();
    const lessonsByCourse = new Map<string, PublicCatalogLessonRow[]>();
    for (const lesson of lessonRows) {
      const lessons = lessonsByCourse.get(lesson.courseId) ?? [];
      lessons.push(lesson);
      lessonsByCourse.set(lesson.courseId, lessons);
    }
    if (courseRows.length !== historyIds.length || courseIds.length !== historyIds.length) {
      throw new Error('Catalog projection is inconsistent with its eligible page.');
    }
    return courseRows.map((row) =>
      PublicCatalogPersistenceMapper.toItem(row, lessonsByCourse.get(row.courseId) ?? []),
    );
  }

  private table(name: string): string {
    const schema =
      this.dataSource.options.type === 'postgres' ? this.dataSource.options.schema : undefined;
    if (schema === undefined)
      throw new Error('Catalog reads require a configured PostgreSQL schema.');
    return `"${schema}"."${name}"`;
  }
}

function escapeLike(value: string): string {
  return value.replaceAll('!', '!!').replaceAll('%', '!%').replaceAll('_', '!_');
}
