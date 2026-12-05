import { EntityManager, SelectQueryBuilder } from 'typeorm';
import { paginate } from 'nestjs-paginate';

import {
  CatalogAuthorCoursePage,
  CatalogAuthorDetailOutcome,
  CatalogAuthorListQuery,
} from '../../../application/contracts/catalog-author-read.contracts';
import { CatalogAuthorReadPort } from '../../../application/interfaces/catalog-author-read.port';
import { CourseEntity } from '../entities/course.entity';
import { CourseRevisionEntity } from '../entities/course-revision.entity';
import { AuthorCoursePersistenceMapper } from '../mappers/author-course.persistence-mapper';

const MAX_SAFE_OFFSET = BigInt(Number.MAX_SAFE_INTEGER);

export class TypeOrmAuthorCatalogRepository implements CatalogAuthorReadPort {
  public constructor(private readonly entityManager: EntityManager) {}

  public async findByCourseId(
    actorId: string,
    courseId: string,
  ): Promise<CatalogAuthorDetailOutcome> {
    const exists = await this.entityManager
      .getRepository(CourseEntity)
      .createQueryBuilder('course')
      .select('course.id', 'courseId')
      .where('course.id = :courseId', { courseId })
      .getRawOne();
    if (exists === undefined) return { kind: 'course_not_found' };
    const course = await this.entityManager
      .getRepository(CourseEntity)
      .findOneBy({ id: courseId, ownerId: actorId });
    if (course === null) return { kind: 'not_owner' };
    return { kind: 'found', course: AuthorCoursePersistenceMapper.toDomain(course) };
  }

  public async list(
    actorId: string,
    query: CatalogAuthorListQuery,
  ): Promise<CatalogAuthorCoursePage> {
    const courses = this.scopedCourses(actorId, query);
    const offset = (BigInt(query.page) - 1n) * BigInt(query.limit);
    if (offset > MAX_SAFE_OFFSET) {
      return { courses: [], totalItems: await courses.clone().getCount() };
    }
    const page = await paginate(
      {
        page: query.page,
        limit: query.limit,
        path: '/api/v1/courses',
        sortBy: [
          ['updatedAt', 'DESC'],
          ['id', 'DESC'],
        ],
      },
      courses,
      {
        sortableColumns: ['updatedAt', 'id'],
        defaultSortBy: [
          ['updatedAt', 'DESC'],
          ['id', 'DESC'],
        ],
        defaultLimit: 20,
        maxLimit: 50,
        searchableColumns: [],
      },
    );
    return {
      courses: page.data.map((course) => AuthorCoursePersistenceMapper.toDomain(course)),
      totalItems: page.meta.totalItems ?? 0,
    };
  }

  private scopedCourses(
    actorId: string,
    query: CatalogAuthorListQuery,
  ): SelectQueryBuilder<CourseEntity> {
    const courses = this.entityManager
      .getRepository(CourseEntity)
      .createQueryBuilder('course')
      .where('course.owner_id = :actorId', { actorId });
    if (query.search === undefined && query.state === undefined) return courses;
    courses.innerJoin(
      CourseRevisionEntity,
      'revision',
      `revision.course_id = course.id
       AND ((course.current_initial_candidate_id IS NOT NULL
             AND course.current_published_revision_id IS NULL
             AND revision.id = course.current_initial_candidate_id
             AND revision.kind = 'INITIAL'
             AND revision.lifecycle <> 'SUPERSEDED')
         OR (course.current_initial_candidate_id IS NULL
             AND course.current_published_revision_id IS NOT NULL
             AND revision.id = course.current_published_revision_id
             AND revision.kind IN ('INITIAL','MINOR','ADDITIVE','SUBSTANTIAL')
             AND revision.lifecycle = 'ACCEPTED'))`,
    );
    if (query.search !== undefined) {
      if (query.search.includes('\u0000')) {
        courses.andWhere('1 = 0');
        return courses;
      }
      courses.andWhere("revision.title ILIKE '%' || :search || '%' ESCAPE '!'", {
        search: escapeLike(query.search),
      });
    }
    if (query.state !== undefined)
      courses.andWhere('revision.lifecycle = :state', { state: query.state });
    return courses;
  }
}

function escapeLike(value: string): string {
  return value.replaceAll('!', '!!').replaceAll('%', '!%').replaceAll('_', '!_');
}
