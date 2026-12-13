import { randomUUID } from 'node:crypto';
import type { EntityManager } from 'typeorm';

import type { Nullable } from '#shared/types/absence.types';
import { LearnerReviewUnavailableError } from '../../../application/contracts/learner-review.contracts';
import type {
  LearnerReviewRepository,
  SaveLearnerReviewInput,
} from '../../../application/interfaces/learner-review.repository';
import type { LearnerReview, LearnerReviewKey } from '../../../domain/learner-review';
import { LearnerReviewEntity } from '../entities/learner-review.entity';
import type { LearnerReviewPersistenceMapper } from '../mappers/learner-review.persistence-mapper';

export interface TypeOrmLearnerReviewRepositoryDependencies {
  readonly manager: EntityManager;
  readonly mapper: LearnerReviewPersistenceMapper;
}

export class TypeOrmLearnerReviewRepository implements LearnerReviewRepository {
  public constructor(private readonly dependencies: TypeOrmLearnerReviewRepositoryDependencies) {}

  public async findOwn(input: LearnerReviewKey): Promise<Nullable<LearnerReview>> {
    const row = await this.dependencies.manager.getRepository(LearnerReviewEntity).findOneBy(input);
    return row === null ? null : this.dependencies.mapper.toDomain(row, input);
  }

  public async upsert(input: SaveLearnerReviewInput): Promise<LearnerReview> {
    const { manager, mapper } = this.dependencies;
    const key: LearnerReviewKey = { courseId: input.courseId, learnerId: input.learnerId };
    // The conflict branch replaces the editable fields together and preserves identity and creation time.
    await manager
      .getRepository(LearnerReviewEntity)
      .createQueryBuilder()
      .insert()
      .values(mapper.toInsert(input, randomUUID()))
      .orUpdate(['rating', 'body', 'updated_at'], ['course_id', 'learner_id'])
      .updateEntity(false)
      .execute();

    const review = await this.findOwn(key);
    if (review === null) throw new LearnerReviewUnavailableError();
    return review;
  }
}
