import {
  CatalogMediaBindingRollbackSentinel,
  mapCatalogMediaBindingRollback,
} from '../../../catalog/application/services/catalog-media-binding-rollback';
import type { CommerceOrderCapturedNotificationV1 } from '../../domain/commerce-outbox-event.types';
import type { UtcInstant, Uuid } from '../../domain/commerce-receipt.types';
import {
  CommerceFreshCaptureRevokedInvariantError,
  CommerceTerminalInvariantError,
  type CaptureOrderDependencies,
  type FrozenTerminalOutcome,
  type LockedTerminalOrder,
  type OrderTerminalInput,
  type OrderTerminalResult,
} from '../contracts/order-terminal.contracts';
import { terminalProblem, terminalSuccess } from '../helpers/order-terminal.outcomes';
import type {
  CommerceCaptureTransactionScope,
  CommerceTransactionScope,
} from '../interfaces/commerce-transaction.port';
import { executeOrderTerminal } from './execute-order-terminal';
import { transitionTerminalOrder } from './transition-terminal-order';

type CommerceCaptureMediaFailureCode = 'MEDIA_CONTENT_NOT_READY' | 'MEDIA_BRIDGE_UNAVAILABLE';

class CommerceCaptureMediaUnavailableError extends Error {
  public constructor(public readonly category: CommerceCaptureMediaFailureCode) {
    super('Commerce capture media binding failed.');
    this.name = 'CommerceCaptureMediaUnavailableError';
  }
}

/** Captures one owner reservation with the exact immutable seal, Learning grant and notification. */
export class CaptureOrderUseCase {
  public constructor(private readonly dependencies: CaptureOrderDependencies) {}

  public async execute(command: OrderTerminalInput): Promise<OrderTerminalResult> {
    try {
      return await this.dependencies.transactions.run({
        capture: true,
        execute: (scope) =>
          executeOrderTerminal(scope, {
            operation: 'CAPTURE',
            command,
            dependencies: this.dependencies,
            applyFresh: ({ scope, locked, now }) => this.capture(scope, locked, now),
          }),
      });
    } catch (error) {
      // Only the Catalog result sentinel is translated, after the transaction has rolled back.
      if (error instanceof CatalogMediaBindingRollbackSentinel) {
        throw new CommerceCaptureMediaUnavailableError(mapCatalogMediaBindingRollback(error).code);
      }
      throw error;
    }
  }

  private async capture(
    scope: CommerceCaptureTransactionScope,
    locked: LockedTerminalOrder,
    now: UtcInstant,
  ): Promise<FrozenTerminalOutcome> {
    if (Date.parse(now) >= Date.parse(locked.attempt.expiresAt)) {
      return terminalProblem('CAPTURE', 'reservation_expired');
    }
    if (locked.account.heldMinorUnits < locked.reservation.heldMinorUnits) {
      return terminalProblem('CAPTURE', 'reservation_not_capturable');
    }

    await sealCaptureRevisions(scope, locked);
    await grantCapturedItems(scope, locked, now);
    const captured = await transitionTerminalOrder(scope, locked, 'CAPTURED', now);
    await insertCapturedNotification(scope, locked, this.dependencies.ids.create(), now);
    return terminalSuccess('CAPTURE', locked, captured);
  }
}

async function sealCaptureRevisions(
  scope: CommerceCaptureTransactionScope,
  locked: LockedTerminalOrder,
): Promise<void> {
  for (const revision of locked.revisions) {
    const attempt = await scope.catalogMediaBinding.sealForAcquisition({
      catalogSnapshotId: revision.courseRevisionId,
    });
    switch (attempt.kind) {
      case 'NOT_READY':
      case 'UNAVAILABLE':
        throw new CatalogMediaBindingRollbackSentinel(attempt);
      case 'SEALED':
      case 'ALREADY_SEALED':
        if (attempt.catalogSnapshotId !== revision.courseRevisionId) {
          throw new CommerceTerminalInvariantError();
        }
    }
  }
}

async function grantCapturedItems(
  scope: CommerceTransactionScope,
  locked: LockedTerminalOrder,
  capturedAt: UtcInstant,
): Promise<void> {
  for (const item of locked.items) {
    const result = await scope.learningGrants.grantCapturedAcquisition({
      acquisitionId: item.id,
      learnerId: locked.order.actorId,
      courseId: item.courseId,
      acquiredCourseRevisionId: item.courseRevisionId,
      capturedOrderId: locked.order.id,
      capturedAttemptReservationId: locked.reservation.id,
      capturedAt,
    });
    if (result.outcome === 'ALREADY_REVOKED') throw new CommerceFreshCaptureRevokedInvariantError();
  }
}

async function insertCapturedNotification(
  scope: CommerceTransactionScope,
  locked: LockedTerminalOrder,
  eventId: Uuid,
  capturedAt: UtcInstant,
): Promise<void> {
  const { order } = locked;
  const payload: CommerceOrderCapturedNotificationV1 = {
    schemaVersion: 1,
    eventId,
    orderId: order.id,
    actorId: order.actorId,
    currencyCode: order.currencyCode,
    totalMinorUnits: order.totalMinorUnits,
    capturedAt,
  };
  const inserted = await scope.outbox.insert({
    event: {
      id: eventId,
      orderId: order.id,
      dedupeKey: eventId,
      payloadVersion: 1,
      payload,
      state: 'PENDING',
      ownerToken: null,
      leaseExpiresAt: null,
      attemptCount: 0,
      nextAttemptAt: capturedAt,
      deliveredAt: null,
      permanentFailureCode: null,
      lastFailureCode: null,
      createdAt: capturedAt,
      updatedAt: capturedAt,
      version: 0,
    },
  });
  if (inserted.kind !== 'INSERTED') throw new CommerceTerminalInvariantError();
}
