import type { EntityManager } from 'typeorm';

import {
  LearningMediaAccessUnavailableError,
  type LearningSelectedMinorReadinessBranch,
  type LearningSelectedMinorReadinessBranchResult,
} from '../../application/contracts/learning-media-access.contracts';

export interface CreateLearningSelectedMinorReadinessBranchInput {
  readonly manager: EntityManager;
}

export interface CreateLearningSelectedMinorReadinessBranchResult {
  readonly branch: LearningSelectedMinorReadinessBranch;
}

/** Selected MINOR requires a separately delivered readiness supplier. */
export class LearningSelectedMinorReadinessBranchFactory {
  public createForManager(
    input: CreateLearningSelectedMinorReadinessBranchInput,
  ): CreateLearningSelectedMinorReadinessBranchResult {
    const manager = input.manager;
    return { branch: { resolve: () => resolveSelectedMinor(manager) } };
  }
}

async function resolveSelectedMinor(
  manager: EntityManager,
): Promise<LearningSelectedMinorReadinessBranchResult> {
  if (manager.queryRunner?.isTransactionActive !== true || manager.queryRunner.isReleased) {
    throw new LearningMediaAccessUnavailableError();
  }
  // No accepted readiness supplier is callable for this selected revision.
  throw new LearningMediaAccessUnavailableError();
}
