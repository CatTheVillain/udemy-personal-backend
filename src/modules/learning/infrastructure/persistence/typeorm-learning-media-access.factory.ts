import type { EntityManager } from 'typeorm';

import type { TypeOrmCatalogLearningSnapshotFactory } from '../../../catalog/infrastructure/persistence/typeorm-catalog-learning-snapshot.factory';
import { LearningMediaAccessUnavailableError } from '../../application/contracts/learning-media-access.contracts';
import {
  LearningAccessPolicy,
  type LearningAccessPolicyConstructorInput,
} from '../../application/services/learning-access.policy';
import type { ActorEnrollmentTargetHint } from '../../application/contracts/enrollment.contracts';
import type {
  LearningTargetInput,
  ResolveLearningAccessResult,
} from '../../application/contracts/learning-access.contracts';
import type { LearningCatalogMediaReadProvider } from './learning-catalog-media-read.provider';
import type { LearningSelectedMinorReadinessBranchFactory } from './learning-selected-minor-readiness-branch.factory';
import type { EnrollmentPersistenceMapper } from './mappers/enrollment.persistence-mapper';
import { TypeOrmEnrollmentRepository } from './repositories/typeorm-enrollment.repository';

export interface TypeOrmLearningMediaAccessFactoryConstructorInput {
  readonly enrollmentMapper: EnrollmentPersistenceMapper;
  readonly catalogFactory: typeof TypeOrmCatalogLearningSnapshotFactory;
  readonly mediaReadProvider: LearningCatalogMediaReadProvider;
  readonly selectedMinorReadinessBranchFactory: LearningSelectedMinorReadinessBranchFactory;
}

export interface LearningMediaAccessFactoryWithManagerInput {
  readonly manager: EntityManager;
}

export interface LearningMediaAccessPrivateScope {
  readonly policy: LearningAccessPolicy;
  readonly resolveTarget: (
    input: LearningTargetInput,
    hint: ActorEnrollmentTargetHint,
  ) => Promise<ResolveLearningAccessResult>;
}

/** Keeps authorization collaborators private and bound to the transaction that owns the locks. */
export class TypeOrmLearningMediaAccessFactory {
  public constructor(
    private readonly dependencies: TypeOrmLearningMediaAccessFactoryConstructorInput,
  ) {}

  public async withManager(
    input: LearningMediaAccessFactoryWithManagerInput,
  ): Promise<LearningMediaAccessPrivateScope> {
    const { manager } = input;
    const {
      enrollmentMapper,
      catalogFactory,
      mediaReadProvider,
      selectedMinorReadinessBranchFactory,
    } = this.dependencies;
    const enrollmentRepository = new TypeOrmEnrollmentRepository({
      manager,
      mapper: enrollmentMapper,
    });
    const catalogScopedPorts = catalogFactory.withManager(manager);
    const mediaRead = await mediaReadProvider.createForManager({ manager });
    if (mediaRead.kind !== 'CONSTRUCTED') throw new LearningMediaAccessUnavailableError();
    const { branch } = selectedMinorReadinessBranchFactory.createForManager({ manager });
    const policyDependencies: LearningAccessPolicyConstructorInput = {
      enrollmentRepository,
      catalogScopedPorts,
      mediaRead: mediaRead.read,
      selectedMinorReadiness: branch,
    };
    return {
      policy: new LearningAccessPolicy(policyDependencies),
      resolveTarget: (request, hint) =>
        LearningAccessPolicy.resolveTarget(
          request,
          hint,
          catalogScopedPorts.snapshot,
          enrollmentRepository,
        ),
    };
  }
}
