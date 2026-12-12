import type { DataSource } from 'typeorm';

import type {
  ActorEnrollmentHintReader,
  FindActorEnrollmentTargetHintInput,
  FindActorEnrollmentTargetHintResult,
} from '../../application/contracts/enrollment.contracts';
import { LearningMediaAccessUnavailableError } from '../../application/contracts/learning-media-access.contracts';
import { EnrollmentEntity } from './entities/enrollment.entity';
import type { EnrollmentTargetHintReadMapper } from './mappers/enrollment-target-hint.read-mapper';

export interface ActorEnrollmentTargetHintReadAdapterInput {
  readonly dataSource: DataSource;
  readonly mapper: EnrollmentTargetHintReadMapper;
}

/** Returns a non-authoritative owned scalar hint after releasing its connection. */
export class ActorEnrollmentTargetHintReadAdapter implements ActorEnrollmentHintReader {
  public constructor(private readonly dependencies: ActorEnrollmentTargetHintReadAdapterInput) {}

  public async findActorOwnedHint(
    input: FindActorEnrollmentTargetHintInput,
  ): Promise<FindActorEnrollmentTargetHintResult> {
    try {
      const runner = this.dependencies.dataSource.createQueryRunner();
      try {
        const row = await runner.manager.getRepository(EnrollmentEntity).findOne({
          where: { learnerId: input.actorId, enrollmentId: input.enrollmentTarget },
          select: { courseId: true, acquiredCourseRevisionId: true },
        });
        return { hint: row === null ? null : this.dependencies.mapper.toHint(row) };
      } finally {
        await runner.release();
      }
    } catch {
      throw new LearningMediaAccessUnavailableError();
    }
  }
}
