import { createHash } from 'node:crypto';

import {
  PasswordResetDelivery,
  PasswordResetDeliveryPort,
  PasswordResetDeliveryResult,
} from '../../../src/modules/identity/application/recovery/contracts/password-reset-delivery.contracts';

import { RecoveryDatabase } from './password-recovery.database';

export interface ResetHandoff {
  readonly input: PasswordResetDelivery;
  readonly tokenHash: string;
  readonly committedIntentState: string;
}

export interface HeldDelivery {
  readonly reached: Promise<ResetHandoff>;
  release(outcome: PasswordResetDeliveryResult): void;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

export class RecoveryDeliveryProbe implements PasswordResetDeliveryPort {
  private readonly handoffs: ResetHandoff[] = [];
  private waiting: Deferred<ResetHandoff> | undefined;
  private next: ((handoff: ResetHandoff) => Promise<PasswordResetDeliveryResult>) | undefined;

  public constructor(private readonly database: RecoveryDatabase) {}

  public async deliver(input: PasswordResetDelivery): Promise<PasswordResetDeliveryResult> {
    const tokenHash = createHash('sha256').update(input.rawToken).digest('hex');
    const [token, intent] = await Promise.all([
      this.database.tokenByHash(tokenHash),
      this.database.intent(input.intentId),
    ]);
    if (token.id !== intent.reset_token_id || token.user_id !== input.userId) {
      throw new Error('Delivery received a token or intent outside the committed issuance.');
    }
    const handoff = { input, tokenHash, committedIntentState: intent.state };
    if (this.waiting === undefined) this.handoffs.push(handoff);
    else {
      this.waiting.resolve(handoff);
      this.waiting = undefined;
    }
    const next = this.next;
    this.next = undefined;
    return next === undefined ? 'acknowledged' : next(handoff);
  }

  public setNextOutcome(outcome: PasswordResetDeliveryResult): void {
    this.next = async (): Promise<PasswordResetDeliveryResult> => outcome;
  }

  public failNext(syntheticMarker: string): void {
    this.next = async (): Promise<PasswordResetDeliveryResult> => {
      throw new Error(syntheticMarker);
    };
  }

  public holdNext(): HeldDelivery {
    const reached = deferred<ResetHandoff>();
    const outcome = deferred<PasswordResetDeliveryResult>();
    this.next = async (handoff): Promise<PasswordResetDeliveryResult> => {
      reached.resolve(handoff);
      return outcome.promise;
    };
    return { reached: reached.promise, release: outcome.resolve };
  }

  public async take(): Promise<ResetHandoff> {
    const handoff = this.handoffs.shift();
    if (handoff !== undefined) return handoff;
    if (this.waiting !== undefined) throw new Error('A handoff observer is already waiting.');
    this.waiting = deferred<ResetHandoff>();
    return this.waiting.promise;
  }

  public count(): number {
    return this.handoffs.length;
  }

  public clear(): void {
    this.handoffs.length = 0;
    this.waiting = undefined;
    this.next = undefined;
  }
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {
    throw new Error('Deferred delivery resolver was not initialized.');
  };
  const promise = new Promise<T>((fulfill) => {
    resolve = fulfill;
  });
  return { promise, resolve };
}
