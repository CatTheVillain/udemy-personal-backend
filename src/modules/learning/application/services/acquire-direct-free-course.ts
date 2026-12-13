import { CatalogDirectFreeOfferUnavailableError } from '../../../catalog/application/contracts/catalog-direct-free-offer.contracts';
import { CatalogMediaBindingUnavailableError } from '../../../catalog/application/contracts/catalog-media-binding.contracts';
import type { CatalogMediaBindingCapturePort } from '../../../catalog/application/interfaces/catalog-media-binding.ports';
import {
  CatalogMediaBindingRollbackSentinel,
  mapCatalogMediaBindingRollback,
} from '../../../catalog/application/services/catalog-media-binding-rollback';
import {
  DirectFreeAcquisitionUnavailableError,
  type AcquireDirectFreeCourseInput,
  type AcquireDirectFreeCourseResult,
  type DirectFreeTerminalRequest,
} from '../contracts/direct-free-acquisition.contracts';
import type {
  DirectFreeAcquisitionRequestRepository,
  DirectFreeAcquisitionTransactionPort,
  DirectFreeAcquisitionTransactionScope,
  DirectFreeEnrollmentRepository,
} from '../interfaces/direct-free-acquisition-transaction.port';

export class AcquireDirectFreeCourse {
  public constructor(private readonly transaction: DirectFreeAcquisitionTransactionPort) {}

  public async execute(
    input: AcquireDirectFreeCourseInput,
  ): Promise<AcquireDirectFreeCourseResult> {
    try {
      return await this.transaction.run((scope) => this.acquire(scope, input));
    } catch (error: unknown) {
      if (error instanceof CatalogMediaBindingRollbackSentinel) {
        const rollback = mapCatalogMediaBindingRollback(error);
        switch (rollback.kind) {
          case 'NOT_READY':
          case 'UNAVAILABLE':
            return { kind: 'UNAVAILABLE' };
        }
      }
      if (
        error instanceof DirectFreeAcquisitionUnavailableError ||
        error instanceof CatalogDirectFreeOfferUnavailableError ||
        error instanceof CatalogMediaBindingUnavailableError
      ) {
        return { kind: 'UNAVAILABLE' };
      }
      throw error;
    }
  }

  private async acquire(
    scope: DirectFreeAcquisitionTransactionScope,
    input: AcquireDirectFreeCourseInput,
  ): Promise<AcquireDirectFreeCourseResult> {
    const { requests, enrollments, directFreeOffer, catalogMediaBinding } = scope;
    const { learnerId, courseId } = input;
    await requests.lockKey(input);
    const previous = await requests.findTerminal(input);
    if (previous !== null) return this.replay(enrollments, previous, input);

    const offer = await directFreeOffer.resolve({ learnerId, courseId });
    // Both normal Catalog results retain their locks until this exact-key reread.
    const concurrent = await requests.findTerminal(input);
    if (concurrent !== null) return this.replay(enrollments, concurrent, input);
    if (offer.kind === 'NO_OFFER') return { kind: 'NO_OFFER' };
    if (offer.courseId !== courseId) throw new DirectFreeAcquisitionUnavailableError();

    const acquiredCourseRevisionId = offer.acquiredCourseRevisionId;
    const edition = { learnerId, courseId, acquiredCourseRevisionId };
    const binding = { ...edition, idempotencyKey: input.idempotencyKey };
    const existing = await enrollments.lockActiveForEdition(edition);
    if (existing !== null) {
      return this.record(requests, {
        ...binding,
        enrollmentId: existing.enrollmentId,
        outcome: 'ALREADY_ENROLLED',
      });
    }

    await this.seal(catalogMediaBinding, acquiredCourseRevisionId);
    const created = await enrollments.createActive(binding);
    return this.record(requests, {
      ...binding,
      enrollmentId: created.enrollmentId,
      outcome: 'CREATED',
    });
  }

  private async replay(
    enrollments: DirectFreeEnrollmentRepository,
    terminal: DirectFreeTerminalRequest,
    input: AcquireDirectFreeCourseInput,
  ): Promise<AcquireDirectFreeCourseResult> {
    if (
      terminal.learnerId !== input.learnerId ||
      terminal.idempotencyKey !== input.idempotencyKey
    ) {
      throw new DirectFreeAcquisitionUnavailableError();
    }
    if (terminal.courseId !== input.courseId) return { kind: 'IDEMPOTENCY_CONFLICT' };

    const target = await enrollments.lockTarget({
      learnerId: input.learnerId,
      enrollmentId: terminal.enrollmentId,
    });
    if (
      target === null ||
      target.enrollmentId !== terminal.enrollmentId ||
      target.learnerId !== terminal.learnerId ||
      target.courseId !== terminal.courseId ||
      target.acquiredCourseRevisionId !== terminal.acquiredCourseRevisionId ||
      (terminal.outcome !== 'CREATED' && terminal.outcome !== 'ALREADY_ENROLLED') ||
      (terminal.outcome === 'CREATED' && target.directFreeOriginKey !== input.idempotencyKey)
    ) {
      throw new DirectFreeAcquisitionUnavailableError();
    }
    if (target.status === 'REVOKED') return { kind: 'TARGET_REVOKED' };
    if (target.status !== 'ACTIVE') throw new DirectFreeAcquisitionUnavailableError();
    return { kind: 'SUCCESS', replay: true, terminal };
  }

  private async seal(
    catalogMediaBinding: CatalogMediaBindingCapturePort,
    catalogSnapshotId: string,
  ): Promise<void> {
    const attempt = await catalogMediaBinding.sealForAcquisition({ catalogSnapshotId });
    switch (attempt.kind) {
      case 'NOT_READY':
      case 'UNAVAILABLE':
        throw new CatalogMediaBindingRollbackSentinel(attempt);
      case 'SEALED':
      case 'ALREADY_SEALED':
        if (attempt.catalogSnapshotId === catalogSnapshotId) return;
    }
    throw new DirectFreeAcquisitionUnavailableError();
  }

  private async record(
    requests: DirectFreeAcquisitionRequestRepository,
    terminal: DirectFreeTerminalRequest,
  ): Promise<AcquireDirectFreeCourseResult> {
    await requests.insertTerminal(terminal);
    return { kind: 'SUCCESS', replay: false, terminal };
  }
}
