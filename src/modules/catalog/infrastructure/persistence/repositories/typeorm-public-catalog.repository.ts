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
    const visibilityProvenance = `(
      (visibility.source_kind = 'INITIAL_MARKER'
        AND visibility.marker_history_id = history.id
        AND visibility.current_event_id IS NULL
        AND visibility.restriction_scope = 'NONE'
        AND visibility.restriction_reason = 'NONE'
        AND history.course_version = course.course_version)
      OR
      (visibility.source_kind = 'MODERATION_EVENT'
        AND visibility.marker_history_id IS NULL
        AND event.id IS NOT NULL
        AND event.resulting_course_version = visibility.course_version
        AND event.after_listing_state = visibility.listing_state
        AND event.after_listing_reason = visibility.listing_reason
        AND event.after_restriction_scope = visibility.restriction_scope
        AND event.after_restriction_reason = visibility.restriction_reason
        AND (SELECT count(*) FROM ${affected} current_affected WHERE current_affected.event_id = event.id) = event.affected_lesson_count
        AND NOT EXISTS (
          SELECT 1
          FROM ${affected} unknown_affected
          LEFT JOIN ${lessons} member
            ON member.course_revision_id = revision.id
           AND member.stable_lesson_id = unknown_affected.stable_lesson_id
          WHERE unknown_affected.event_id = event.id
            AND member.stable_lesson_id IS NULL
        )
      )
    )`;
    return manager
      .getRepository(CoursePublicationHistoryEntity)
      .createQueryBuilder('history')
      .innerJoin(
        'catalog_courses',
        'course',
        'course.id = history.course_id AND course.current_published_revision_id = history.published_revision_id',
      )
      .innerJoin(
        'catalog_course_revisions',
        'revision',
        "revision.id = history.published_revision_id AND revision.course_id = course.id AND revision.kind = 'INITIAL' AND revision.lifecycle = 'ACCEPTED'",
      )
      .innerJoin(
        'catalog_course_public_listings',
        'listing',
        'listing.course_id = course.id AND listing.publication_history_id = history.id',
      )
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
