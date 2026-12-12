import { createHash } from 'node:crypto';

import type { UtcInstant } from '../../domain/commerce-receipt.types';
import {
  CommerceTerminalInvariantError,
  type FrozenTerminalOutcome,
  type LockedTerminalOrder,
  type OrderTerminalInput,
  type OrderTerminalPolicyDependencies,
  type OrderTerminalResult,
} from '../contracts/order-terminal.contracts';
import {
  frozenTerminalOutcome,
  terminalProblem,
  toTerminalResult,
} from '../helpers/order-terminal.outcomes';
import type { TerminalReceiptOperation } from '../interfaces/commerce-receipt.repository.port';
import type { CommerceTransactionScope } from '../interfaces/commerce-transaction.port';
import { lockTerminalOrder } from './lock-terminal-order';

interface FreshOrderTerminalInput<Scope extends CommerceTransactionScope> {
  readonly scope: Scope;
  readonly locked: LockedTerminalOrder;
  readonly now: UtcInstant;
}

interface ExecuteOrderTerminalInput<Scope extends CommerceTransactionScope> {
  readonly operation: TerminalReceiptOperation;
  readonly command: OrderTerminalInput;
  readonly dependencies: OrderTerminalPolicyDependencies;
  applyFresh(input: FreshOrderTerminalInput<Scope>): Promise<FrozenTerminalOutcome>;
}

/** Admits and freezes each public terminal command inside its one outer transaction. */
export async function executeOrderTerminal<Scope extends CommerceTransactionScope>(
  scope: Scope,
  input: ExecuteOrderTerminalInput<Scope>,
): Promise<OrderTerminalResult> {
  const { operation, command, dependencies, applyFresh } = input;
  const { clock, ids } = dependencies;
  const actorId = command.actorId.toLowerCase();
  const orderId = command.orderId.toLowerCase();
  const requestFingerprint = createHash('sha256')
    .update(JSON.stringify({ operation, actorId, orderId }))
    .digest('hex');

  const admission = await scope.receipts.admit({
    terminal: {
      id: ids.create(),
      actorId,
      idempotencyKey: command.idempotencyKey,
      operation,
      requestFingerprint,
    },
  });
  switch (admission.kind) {
    case 'EXACT_REPLAY':
      return toTerminalResult(frozenTerminalOutcome(admission.receipt, operation), true);
    case 'MISMATCH':
      return toTerminalResult(terminalProblem(operation, 'idempotency_key_conflict'), false);
    case 'PENDING_BUSY':
      return toTerminalResult(terminalProblem(operation, 'idempotency_key_busy'), false);
    case 'INSERTED': {
      const hint = await scope.orders.readActorScopedTerminalRouting({
        orderId,
        actorId,
        includeOrderItemIds: true,
      });
      let payload: FrozenTerminalOutcome;
      if (hint === null) {
        payload = terminalProblem(operation, 'order_not_found');
      } else {
        const locked = await lockTerminalOrder(scope, hint);
        payload =
          locked.reservation.state === 'RESERVED'
            ? await applyFresh({ scope, locked, now: clock.now() })
            : terminalProblem(operation, 'reservation_already_terminal');
      }
      const completed = await scope.receipts.complete({
        receiptId: admission.receipt.id,
        expectedVersion: admission.receipt.version,
        payload,
      });
      if (completed.kind !== 'COMPLETED') throw new CommerceTerminalInvariantError();
      return toTerminalResult(frozenTerminalOutcome(completed.receipt, operation), false);
    }
  }
}
