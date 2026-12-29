import type { EntityManager } from 'typeorm';

import type {
  CatalogMediaStartContextDecision,
  CatalogMediaStartContextReader,
  CatalogMediaStartContextRequest,
  CatalogMediaStartOwnerHintInput,
} from '../../application/contracts/catalog-media-start-context.contracts';
import { CourseRevisionLessonEntity } from './entities/course-revision-lesson.entity';
import { CourseEntity } from './entities/course.entity';
import { CatalogMediaStartContextMapper } from './mappers/catalog-media-start-context.mapper';
import { TypeOrmCatalogAuthoringRepository } from './repositories/typeorm-catalog-authoring.repository';

/** Binds the Catalog ownership hint and the authoritative draft read to the START manager. */
export class CatalogMediaStartContextReaderFactory {
  public forManager(manager: EntityManager): CatalogMediaStartContextReader {
    requireActiveTransaction(manager);
    return new TypeOrmCatalogMediaStartContextReader(manager);
  }
}

class TypeOrmCatalogMediaStartContextReader implements CatalogMediaStartContextReader {
  public constructor(private readonly manager: EntityManager) {}

  public async hasOwnerHint(input: CatalogMediaStartOwnerHintInput): Promise<boolean> {
    requireActiveTransaction(this.manager);
    const course = await this.manager.getRepository(CourseEntity).findOne({
      select: { id: true },
      where: { id: input.courseId, ownerId: input.actorId },
    });
    return course !== null;
  }

  public async lockAndReadSelectedDraftLesson({
    actorId,
    selector,
    requestedKind,
  }: CatalogMediaStartContextRequest): Promise<CatalogMediaStartContextDecision> {
    requireActiveTransaction(this.manager);
    // NOWAIT avoids waiting on a Catalog writer that can itself be waiting on the locked User.
    const draft = await new TypeOrmCatalogAuthoringRepository(
      this.manager,
    ).readLockedExactAuthorableMediaDraft(
      {
        actorId,
        courseId: selector.courseId,
        revisionId: selector.targetRevisionId,
      },
      true,
    );
    if (draft.kind !== 'LOCKED') return { kind: 'DENIED' };
    const { course, revision } = draft;
    if (revision.kind !== 'INITIAL' && revision.kind !== 'PENDING_LATER') return { kind: 'DENIED' };

    const membership = await this.manager.getRepository(CourseRevisionLessonEntity).findOne({
      where: { courseRevisionId: revision.id, stableLessonId: selector.stableLessonId },
      lock: { mode: 'pessimistic_read', onLocked: 'nowait' },
    });
    if (membership === null) return { kind: 'DENIED' };
    return CatalogMediaStartContextMapper.toDecision(course, membership, requestedKind);
  }
}

function requireActiveTransaction(manager: EntityManager): void {
  const runner = manager.queryRunner;
  if (runner === undefined || runner.isReleased || !runner.isTransactionActive) {
    throw new Error('Catalog Media START scope requires an active transaction manager.');
  }
}
