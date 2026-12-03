import { randomUUID } from 'node:crypto';

import { EntityManager } from 'typeorm';

import {
  CreateCourseCommand,
  ReplaceInitialCandidateCommand,
} from '../../../application/contracts/catalog-authoring.contracts';
import {
  CatalogAuthoringRepositoryPort,
  ReplaceInitialCandidateResult,
} from '../../../application/interfaces/catalog.ports';
import { AuthorCourse, CatalogAuthoredSnapshot } from '../../../domain/catalog.types';
import { CourseEntity } from '../entities/course.entity';
import { CourseRevisionEntity } from '../entities/course-revision.entity';
import { CourseRevisionLessonEntity } from '../entities/course-revision-lesson.entity';
import { AuthorCoursePersistenceMapper } from '../mappers/author-course.persistence-mapper';

export class TypeOrmCatalogAuthoringRepository implements CatalogAuthoringRepositoryPort {
  public constructor(private readonly entityManager: EntityManager) {}

  public async createInitial(command: CreateCourseCommand): Promise<AuthorCourse> {
    const courses = this.entityManager.getRepository(CourseEntity);
    const course = await courses.save(
      courses.create({
        ownerId: command.actorId,
        currentInitialCandidateId: null,
        currentPublishedRevisionId: null,
        courseVersion: 0,
      }),
    );
    const revision = await this.createInitialRevision(course.id, 1, 1, command.snapshot);
    course.currentInitialCandidateId = revision.id;
    return AuthorCoursePersistenceMapper.toDomain(await courses.save(course));
  }

  public async replaceInitial(
    command: ReplaceInitialCandidateCommand,
  ): Promise<ReplaceInitialCandidateResult> {
    const revisionId = command.revisionId.toLowerCase();
    const courses = this.entityManager.getRepository(CourseEntity);
    const course = await courses.findOne({
      where: { id: command.courseId },
      lock: { mode: 'pessimistic_write' },
    });
    if (course === null) return { kind: 'course_not_found' };
    if (course.ownerId !== command.actorId) return { kind: 'not_owner' };
    if (course.currentPublishedRevisionId !== null) return { kind: 'initial_candidate_superseded' };
    if (course.currentInitialCandidateId !== revisionId) {
      const revision = await this.entityManager.getRepository(CourseRevisionEntity).findOneBy({
        id: revisionId,
        courseId: course.id,
      });
      return revision === null
        ? { kind: 'revision_not_found' }
        : { kind: 'initial_candidate_superseded' };
    }
    const revisions = this.entityManager.getRepository(CourseRevisionEntity);
    const current = await revisions.findOne({
      where: { id: revisionId, courseId: course.id },
      lock: { mode: 'pessimistic_write' },
    });
    if (current === null) return { kind: 'revision_not_found' };
    if (current.lifecycle !== 'DRAFT' && current.lifecycle !== 'RETURNED') {
      return { kind: 'initial_candidate_superseded' };
    }
    current.lifecycle = 'SUPERSEDED';
    await revisions.save(current);
    const replacement = await this.createInitialRevision(
      course.id,
      current.revisionNumber + 1,
      current.initialGeneration + 1,
      command.snapshot,
    );
    course.currentInitialCandidateId = replacement.id;
    return {
      kind: 'replaced',
      course: AuthorCoursePersistenceMapper.toDomain(await courses.save(course)),
    };
  }

  private async createInitialRevision(
    courseId: string,
    revisionNumber: number,
    initialGeneration: number,
    snapshot: CatalogAuthoredSnapshot,
  ): Promise<CourseRevisionEntity> {
    const revisions = this.entityManager.getRepository(CourseRevisionEntity);
    const revision = await revisions.save(
      revisions.create({
        courseId,
        revisionNumber,
        initialGeneration,
        kind: 'INITIAL',
        lifecycle: 'DRAFT',
        title: snapshot.title,
        description: snapshot.description,
        priceAmount: snapshot.priceAmount,
        priceCurrency: snapshot.priceCurrency,
      }),
    );
    const lessons = this.entityManager.getRepository(CourseRevisionLessonEntity);
    await lessons.save(
      snapshot.lessons.map((lesson) =>
        lessons.create({
          courseRevisionId: revision.id,
          stableLessonId: randomUUID(),
          title: lesson.title,
          order: lesson.order,
          contentProvenanceId: lesson.contentProvenanceId,
        }),
      ),
    );
    return revision;
  }
}
