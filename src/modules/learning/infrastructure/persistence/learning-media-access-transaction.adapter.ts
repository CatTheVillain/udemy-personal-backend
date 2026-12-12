import type { DataSource } from 'typeorm';

import {
  LearningMediaAccessUnavailableError,
  type ResolveLearningMediaAccessInput,
  type ResolveLearningMediaAccessResult,
} from '../../application/contracts/learning-media-access.contracts';
import type { LearningMediaAccessPort } from '../../application/interfaces/learning-media-access.port';
import type { ActorEnrollmentTargetHintReadAdapter } from './actor-enrollment-target-hint.read-adapter';
import type { TypeOrmLearningMediaAccessFactory } from './typeorm-learning-media-access.factory';

export interface LearningMediaAccessTransactionAdapterInput {
  readonly dataSource: DataSource;
  readonly hintReadAdapter: ActorEnrollmentTargetHintReadAdapter;
  readonly mediaAccessFactory: TypeOrmLearningMediaAccessFactory;
}

export class LearningMediaAccessTransactionAdapter implements LearningMediaAccessPort {
  public constructor(private readonly dependencies: LearningMediaAccessTransactionAdapterInput) {}

  public async resolve(
    input: ResolveLearningMediaAccessInput,
  ): Promise<ResolveLearningMediaAccessResult> {
    const { dataSource, hintReadAdapter, mediaAccessFactory } = this.dependencies;
    try {
      const { hint } = await hintReadAdapter.findActorOwnedHint({
        actorId: input.actorId,
        enrollmentTarget: input.enrollmentTarget,
      });
      if (hint === null) return { kind: 'DENIED', denial: 'TARGET_HIDDEN' };
      return await dataSource.transaction(async (manager) => {
        try {
          const { policy } = await mediaAccessFactory.withManager({ manager });
          return await policy.resolveMediaAccess(input, hint);
        } catch {
          throw new LearningMediaAccessUnavailableError();
        }
      });
    } catch {
      // Map only after hint cleanup or transaction rollback has finished.
      return { kind: 'UNAVAILABLE' };
    }
  }
}
