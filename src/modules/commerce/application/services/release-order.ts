import type {
  OrderTerminalDependencies,
  OrderTerminalInput,
  OrderTerminalResult,
} from '../contracts/order-terminal.contracts';
import { terminalSuccess } from '../helpers/order-terminal.outcomes';
import { executeOrderTerminal } from './execute-order-terminal';
import { transitionTerminalOrder } from './transition-terminal-order';

/** Releases an owner’s hold while it remains RESERVED, or replays the frozen outcome. */
export class ReleaseOrderUseCase {
  public constructor(private readonly dependencies: OrderTerminalDependencies) {}

  public execute(command: OrderTerminalInput): Promise<OrderTerminalResult> {
    return this.dependencies.transactions.run({
      execute: (scope) =>
        executeOrderTerminal(scope, {
          operation: 'RELEASE',
          command,
          dependencies: this.dependencies,
          applyFresh: async ({ scope, locked, now }) => {
            const released = await transitionTerminalOrder(scope, locked, 'RELEASED', now);
            return terminalSuccess('RELEASE', locked, released);
          },
        }),
    });
  }
}
