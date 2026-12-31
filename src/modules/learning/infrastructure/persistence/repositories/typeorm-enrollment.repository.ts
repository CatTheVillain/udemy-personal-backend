import { randomUUID } from 'node:crypto';
import {
  IsNull,
  PessimisticLockTransactionRequiredError,
  type EntityManager,
  type SelectQueryBuilder,
} from 'typeorm';
import { paginate } from 'nestjs-paginate';

import type { Nullable, Optional } from '#shared/types/absence.types';
import { CapturedAcquisitionPersistenceUnavailableError } from '../../../application/contracts/captured-acquisition.contracts';
import type {
  FindActorEnrollmentTargetHintInput,
  FindEnrollmentByAcquisitionIdInput,
  FindEnrollmentByAcquisitionIdResult,
  InsertActiveEnrollmentIfAbsentInput,
  InsertActiveEnrollmentIfAbsentResult,
  LockedActorEnrollment,
  LockActorEnrollmentForMediaInput,
  LockActorEnrollmentForMediaResult,
  LockEnrollmentByAcquisitionIdInput,
  LockEnrollmentByAcquisitionIdResult,
} from '../../../application/contracts/enrollment.contracts';
import type {
  FindActiveReviewEnrollmentCandidatesInput,
  LearnerReviewEnrollmentRepository,
  LockedReviewEnrollment,
  LockActiveReviewEnrollmentInput,
  ReviewEnrollmentCandidate,
} from '../../../application/contracts/learner-review.contracts';
import type {
  ActorEnrollmentPage,
  ActorEnrollmentHistoryItem,
  ActorEnrollmentOrganizationHistoryItem,
  ListMyLearningInput,
} from '../../../application/contracts/my-learning.contracts';
import type { RevokeAcquisitionAccessInput } from '../../../application/contracts/revoke-acquisition.contracts';
import type {
  EnrollmentOrganization,
  SetEnrollmentOrganizationInput,
  SetEnrollmentOrganizationResult,
} from '../../../application/contracts/learning-organization.contracts';
import { MAX_ORGANIZATION_VERSION } from '../../../application/contracts/learning-organization.contracts';
import type { EnrollmentRepository } from '../../../application/interfaces/enrollment.repository';
import { AcquisitionBindingConflict } from '../../../domain/learning.errors';
import type { EnrollmentOrganizationState } from '../../../domain/learning.types';
import { EnrollmentEntity } from '../entities/enrollment.entity';
import type {
  EnrollmentPersistenceMapper,
  LockedActorEnrollmentRow,
} from '../mappers/enrollment.persistence-mapper';

export interface TypeOrmEnrollmentRepositoryConstructorInput {
  readonly manager: EntityManager;
  readonly mapper: EnrollmentPersistenceMapper;
}

export class TypeOrmEnrollmentRepository
  implements EnrollmentRepository, LearnerReviewEnrollmentRepository
{
  public constructor(private readonly dependencies: TypeOrmEnrollmentRepositoryConstructorInput) {}

  public async findByAcquisitionId(
    input: FindEnrollmentByAcquisitionIdInput,
  ): Promise<FindEnrollmentByAcquisitionIdResult> {
    const row = await this.dependencies.manager.getRepository(EnrollmentEntity).findOneBy({
      acquisitionId: input.acquisitionId,
    });
    if (row !== null && row.directFreeOriginKey !== null) throw new AcquisitionBindingConflict();
    return { enrollment: row === null ? null : this.dependencies.mapper.toPaidDomain(row) };
  }

  public async lockByAcquisitionId(
    input: LockEnrollmentByAcquisitionIdInput,
  ): Promise<LockEnrollmentByAcquisitionIdResult> {
    const row = await this.dependencies.manager.getRepository(EnrollmentEntity).findOne({
      where: { acquisitionId: input.acquisitionId, directFreeOriginKey: IsNull() },
      lock: { mode: 'pessimistic_write' },
    });
    return { enrollment: row === null ? null : this.dependencies.mapper.toPaidDomain(row) };
  }

  /** A collision on acquisition ID leaves the outer transaction able to reread and compare. */
  public async insertActiveIfAbsent(
    input: InsertActiveEnrollmentIfAbsentInput,
  ): Promise<InsertActiveEnrollmentIfAbsentResult> {
    const row = this.dependencies.mapper.toPaidRow({
      ...input,
      enrollmentId: randomUUID(),
      status: 'ACTIVE',
      revocationSourceOrderId: null,
      revocationSourceEventId: null,
      revokedAt: null,
      updatedAt: new Date().toISOString(),
    });
    const result = await this.dependencies.manager
      .createQueryBuilder()
      .insert()
      .into(EnrollmentEntity)
      .values(row)
      .onConflict('(acquisition_id) DO NOTHING')
      .returning(['enrollmentId'])
      .updateEntity(false)
      .execute();
    const returned: unknown = result.raw;
    if (!Array.isArray(returned) || returned.length > 1) {
      throw new CapturedAcquisitionPersistenceUnavailableError();
    }
    if (returned.length === 0) return { kind: 'CONFLICT' };
    const { enrollment } = await this.findByAcquisitionId({ acquisitionId: input.acquisitionId });
    if (enrollment === null || enrollment.enrollmentId !== row.enrollmentId) {
      throw new CapturedAcquisitionPersistenceUnavailableError();
    }
    return { kind: 'INSERTED', enrollment };
  }

  public async lockActorEnrollmentForMedia(
    input: LockActorEnrollmentForMediaInput,
  ): Promise<LockActorEnrollmentForMediaResult> {
    const row = await this.actorEnrollmentLock(input).getOne();
    return {
      enrollment: row === null ? null : this.dependencies.mapper.toLockedActorEnrollment(row),
    };
  }

  /** Rereads the exact, paid-or-free actor row without hydrating an Enrollment. */
  public async lockActorEnrollmentForList(
    input: FindActorEnrollmentTargetHintInput,
  ): Promise<Nullable<LockedActorEnrollment>> {
    // TypeORM checks the transaction for getOne, but not for raw reads.
    if (!this.dependencies.manager.queryRunner?.isTransactionActive) {
      throw new PessimisticLockTransactionRequiredError();
    }
    const row = await this.actorEnrollmentLock(input)
      .select('EnrollmentEntity.learnerId', 'learnerId')
      .addSelect('EnrollmentEntity.enrollmentId', 'enrollmentId')
      .addSelect('EnrollmentEntity.courseId', 'courseId')
      .addSelect('EnrollmentEntity.acquiredCourseRevisionId', 'acquiredCourseRevisionId')
      .addSelect('EnrollmentEntity.status', 'status')
      .getRawOne<LockedActorEnrollmentRow>();
    return row === undefined ? null : this.dependencies.mapper.toLockedActorEnrollment(row);
  }

  public async findActiveReviewCandidates(
    input: FindActiveReviewEnrollmentCandidatesInput,
  ): Promise<readonly ReviewEnrollmentCandidate[]> {
    const rows = await this.dependencies.manager.getRepository(EnrollmentEntity).find({
      where: { courseId: input.courseId, learnerId: input.learnerId, status: 'ACTIVE' },
      select: { acquiredCourseRevisionId: true, enrollmentId: true },
      order: { acquiredCourseRevisionId: 'ASC', enrollmentId: 'ASC' },
    });
    return rows.map((row) => this.dependencies.mapper.toReviewCandidate(row));
  }

  /** The exact row is reread under lock, including when a competing revoke won. */
  public async lockReviewEnrollment(
    input: LockActiveReviewEnrollmentInput,
  ): Promise<Nullable<LockedReviewEnrollment>> {
    const row = await this.dependencies.manager.getRepository(EnrollmentEntity).findOne({
      where: {
        enrollmentId: input.enrollmentId,
        courseId: input.courseId,
        learnerId: input.learnerId,
      },
      select: {
        enrollmentId: true,
        courseId: true,
        learnerId: true,
        acquiredCourseRevisionId: true,
        status: true,
      },
      lock: { mode: 'pessimistic_write' },
    });
    return row === null ? null : this.dependencies.mapper.toLockedReviewEnrollment(row);
  }

  public async listOwned(input: ListMyLearningInput): Promise<ActorEnrollmentPage> {
    const scoped = this.dependencies.manager
      .getRepository(EnrollmentEntity)
      .createQueryBuilder('enrollment')
      .where({ learnerId: input.actorId });
    if (input.organizationState === 'ACTIVE') {
      scoped.andWhere('enrollment.archived_at IS NULL');
    }
    if (input.organizationState === 'ARCHIVED') {
      scoped.andWhere('enrollment.archived_at IS NOT NULL');
    }
    const offset = (BigInt(input.page) - 1n) * BigInt(input.limit);
    if (offset > BigInt(Number.MAX_SAFE_INTEGER)) {
      return { enrollments: [], totalItems: await scoped.getCount() };
    }
    const page = await paginate(
      { page: input.page, limit: input.limit, path: '/api/v1/learning' },
      scoped,
      {
        sortableColumns: ['updatedAt', 'archivedAt', 'enrollmentId'],
        defaultSortBy: [
          [input.organizationState === 'ARCHIVED' ? 'archivedAt' : 'updatedAt', 'DESC'],
          ['enrollmentId', 'DESC'],
        ],
        defaultLimit: 20,
        maxLimit: 50,
        select: listSelect(input.organizationState),
        searchableColumns: [],
      },
    );
    return {
      enrollments: page.data.map((row) =>
        input.organizationState === undefined
          ? this.dependencies.mapper.toHistory(row)
          : this.dependencies.mapper.toOrganizationHistory(row),
      ),
      totalItems: page.meta.totalItems ?? 0,
    };
  }

  /** Serializes a learner's own archive state without touching entitlement fields. */
  public async setOrganization(
    input: SetEnrollmentOrganizationInput,
  ): Promise<SetEnrollmentOrganizationResult> {
    const row = await this.dependencies.manager.getRepository(EnrollmentEntity).findOne({
      where: { learnerId: input.actorId, enrollmentId: input.enrollmentTarget },
      lock: { mode: 'pessimistic_write' },
    });
    if (row === null) return { kind: 'NOT_FOUND' };

    const current = this.dependencies.mapper.toOrganizationHistory(row);
    const desiredAlreadyHolds = current.organizationState === input.organizationState;
    const expected = BigInt(input.expectedOrganizationVersion);
    const version = BigInt(current.organizationVersion);
    if ((expected === version || expected + 1n === version) && desiredAlreadyHolds) {
      return { kind: 'APPLIED', organization: organizationResult(current) };
    }
    if (expected !== version) return { kind: 'CONFLICT' };
    if (version === MAX_ORGANIZATION_VERSION) return { kind: 'UNAVAILABLE' };

    await this.dependencies.manager
      .createQueryBuilder()
      .update(EnrollmentEntity)
      .set({
        archivedAt: input.organizationState === 'ARCHIVED' ? () => 'clock_timestamp()' : null,
        organizationVersion: () => 'organization_version + 1',
      })
      .where('enrollment_id = :enrollmentId', { enrollmentId: row.enrollmentId })
      .execute();
    const changed = await this.dependencies.manager
      .getRepository(EnrollmentEntity)
      .findOneByOrFail({
        enrollmentId: row.enrollmentId,
      });
    return {
      kind: 'APPLIED',
      organization: organizationResult(this.dependencies.mapper.toOrganizationHistory(changed)),
    };
  }

  public async revokeLocked(input: RevokeAcquisitionAccessInput): Promise<void> {
    const result = await this.dependencies.manager.getRepository(EnrollmentEntity).update(
      { acquisitionId: input.acquisitionId, status: 'ACTIVE', directFreeOriginKey: IsNull() },
      {
        status: 'REVOKED',
        revocationSourceOrderId: input.sourceOrderId,
        revocationSourceEventId: input.sourceEventId,
        revokedAt: new Date(input.revokedAt),
        updatedAt: () => 'clock_timestamp()',
      },
    );
    if (result.affected !== 1) throw new Error('Locked enrollment could not be revoked.');
  }

  private actorEnrollmentLock(
    input: FindActorEnrollmentTargetHintInput,
  ): SelectQueryBuilder<EnrollmentEntity> {
    return this.dependencies.manager
      .getRepository(EnrollmentEntity)
      .createQueryBuilder('EnrollmentEntity')
      .setFindOptions({
        where: { learnerId: input.actorId, enrollmentId: input.enrollmentTarget },
        lock: { mode: 'pessimistic_write' },
        take: 1,
      });
  }
}

function listSelect(organizationState: Optional<EnrollmentOrganizationState>): string[] {
  const legacy = [
    'learnerId',
    'enrollmentId',
    'courseId',
    'acquiredCourseRevisionId',
    'status',
    'updatedAt',
  ];
  return organizationState === undefined
    ? legacy
    : [...legacy, 'archivedAt', 'organizationVersion'];
}

function organizationResult(input: ActorEnrollmentOrganizationHistoryItem): EnrollmentOrganization {
  return {
    enrollmentTarget: input.enrollmentTarget,
    organizationState: input.organizationState,
    archivedAt: input.archivedAt,
    organizationVersion: input.organizationVersion,
  };
}
