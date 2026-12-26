import { randomUUID } from 'node:crypto';

import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';

import type { Nullable, Optional } from '#shared/types/absence.types';
import { canonicalizeIdentityEmail } from '#shared/validation/identity-input.validation';
import { PasswordResetDeliveryTerminalState } from '../../../domain/password-recovery.types';
import { IdentityAuthConfig } from '../../authentication/config/identity-auth.config';
import {
  IDENTITY_CLOCK,
  IdentityClock,
} from '../../authentication/contracts/identity-clock.contracts';
import { createOpaqueIdentityToken, sha256Hex } from '../../authentication/helpers/auth-secrets';
import { createThrottleKey } from '../../authentication/helpers/throttle-key';
import { plusMilliseconds } from '../../authentication/policies/identity-session.policy';
import { ScryptPasswordHasher } from '../../credentials/services/password-hasher';
import {
  IDENTITY_TRANSACTION_PORT,
  IdentityTransactionPort,
} from '../../interfaces/identity.ports';
import {
  IssuedRecovery,
  PasswordResetCompletion,
  PasswordResetCompletionOutcome,
  PasswordResetRequest,
  PasswordResetRequestOutcome,
} from '../contracts/identity-recovery.contracts';
import {
  PASSWORD_RESET_DELIVERY_PORT,
  PasswordResetDeliveryPort,
  PasswordResetDeliveryResult,
} from '../contracts/password-reset-delivery.contracts';
import { awaitPasswordResetDelivery } from '../helpers/password-reset-delivery.helper';
import {
  MAX_ACTIVE_PASSWORD_RESET_REQUESTS,
  PASSWORD_RESET_REQUEST_WINDOW_MS,
  PASSWORD_RESET_TOKEN_LIFETIME_MS,
} from '../policies/password-recovery.policy';

@Injectable()
export class IdentityRecoveryService implements OnModuleDestroy {
  private acceptingRequests = true;
  private readonly activeRequests = new Map<symbol, Promise<void>>();
  private readonly unsettledDeliveries = new Set<symbol>();

  public constructor(
    @Inject(IDENTITY_TRANSACTION_PORT) private readonly transactions: IdentityTransactionPort,
    @Inject(IDENTITY_CLOCK) private readonly clock: IdentityClock,
    @Inject(PASSWORD_RESET_DELIVERY_PORT) private readonly delivery: PasswordResetDeliveryPort,
    private readonly config: IdentityAuthConfig,
    private readonly passwordHasher: ScryptPasswordHasher,
  ) {}

  /** Acknowledges receipt independently of issuance and delivery. */
  public requestReset(input: PasswordResetRequest): PasswordResetRequestOutcome {
    if (!this.isAllowedOrigin(input.origin)) return 'forbidden';

    // Timed-out adapters keep their slot until settlement, even after the database work ends.
    const activeSlots = new Set([...this.activeRequests.keys(), ...this.unsettledDeliveries]);
    if (!this.acceptingRequests || activeSlots.size >= MAX_ACTIVE_PASSWORD_RESET_REQUESTS) {
      return 'accepted';
    }

    const email = canonicalizeIdentityEmail(input.email);
    const keyHash = createThrottleKey(this.config, 'password-reset', email, input.remoteAddress);
    if (keyHash === null) return 'accepted';

    const slot = Symbol();
    const work = Promise.resolve().then(async () => this.issueAndDeliver(slot, email, keyHash));
    this.activeRequests.set(slot, work);
    void work.then(() => {
      this.activeRequests.delete(slot);
    });
    return 'accepted';
  }

  /** Drains admitted database work before the data source closes. */
  public async onModuleDestroy(): Promise<void> {
    this.acceptingRequests = false;
    await Promise.all(this.activeRequests.values());
  }

  private async issueAndDeliver(slot: symbol, email: string, keyHash: string): Promise<void> {
    try {
      const issued = await this.transactions.run({
        purpose: 'password_reset_request',
        execute: async (scope): Promise<Nullable<IssuedRecovery>> => {
          const now = this.clock.now();
          const admitted = await scope.passwordResetThrottles.consumeAttempt({
            keyHash,
            now,
            expiresAt: plusMilliseconds(now, PASSWORD_RESET_REQUEST_WINDOW_MS),
          });
          if (!admitted) return null;

          const userId = await scope.users.findIdByNormalizedEmail(email);
          const user =
            userId === null ? undefined : (await scope.users.findLockedByIds([userId]))[0];
          if (user === undefined) {
            await scope.passwordResetTokens.pruneExpired();
            return null;
          }

          const revoked = await scope.passwordResetTokens.revokeActiveByUserId(user.id);
          await scope.passwordResetDeliveryIntents.supersedeUnconfirmed(revoked);

          const tokenId = randomUUID();
          const intentId = randomUUID();
          const issuedAt = this.clock.now();
          const expiresAt = plusMilliseconds(issuedAt, PASSWORD_RESET_TOKEN_LIFETIME_MS);
          const rawToken = createOpaqueIdentityToken();
          await scope.passwordResetTokens.insert({
            id: tokenId,
            userId: user.id,
            tokenHash: sha256Hex(rawToken),
            issuedAt,
            expiresAt,
            revokedAt: null,
            consumedAt: null,
          });
          await scope.passwordResetDeliveryIntents.insert({
            id: intentId,
            resetTokenId: tokenId,
            state: 'pending',
            createdAt: issuedAt,
            updatedAt: issuedAt,
          });
          // No user lock is acquired after the cross-user, skip-locked maintenance pass.
          await scope.passwordResetTokens.pruneExpired();
          return {
            tokenId,
            intentId,
            userId: user.id,
            recipient: user.normalizedEmail,
            rawToken,
            expiresAt,
          };
        },
      });
      if (issued === null) return;

      const delivering = Promise.resolve()
        .then(async () =>
          this.delivery.deliver({
            intentId: issued.intentId,
            userId: issued.userId,
            recipient: issued.recipient,
            rawToken: issued.rawToken,
            expiresAt: issued.expiresAt,
          }),
        )
        .catch((): PasswordResetDeliveryResult => 'unavailable');
      this.unsettledDeliveries.add(slot);
      void delivering.then(() => {
        this.unsettledDeliveries.delete(slot);
      });
      const result = await awaitPasswordResetDelivery(delivering);
      const state: PasswordResetDeliveryTerminalState =
        result === 'acknowledged' ? 'delivered' : result;
      await this.transactions.run({
        purpose: 'password_reset_request',
        execute: async (scope) => {
          const [user] = await scope.users.findLockedByIds([issued.userId]);
          if (user === undefined || !(await scope.passwordResetTokens.lockById(issued.tokenId)))
            return;

          // The pending predicate preserves a supersession committed while delivery was in flight.
          await scope.passwordResetDeliveryIntents.acknowledgePending(issued.intentId, state);
        },
      });
    } catch {
      // A failed issue rolls back. Failed acknowledgement leaves the durable intent pending.
    }
  }

  /** Consumes a token, updates the password, and revokes authenticated sessions atomically. */
  public async completeReset(
    input: PasswordResetCompletion,
  ): Promise<PasswordResetCompletionOutcome> {
    if (!this.isAllowedOrigin(input.origin)) return 'forbidden';

    const tokenHash = sha256Hex(input.token);
    return this.transactions.run({
      execute: async (scope) => {
        const token = await scope.passwordResetTokens.findOwnerByHash(tokenHash);
        if (token === null) return 'invalid_token';
        // All credential changes take the same user lock before token or authenticated-session locks.
        const [user] = await scope.users.findLockedByIds([token.userId]);
        if (user === undefined || !(await scope.passwordResetTokens.lockById(token.id))) {
          return 'invalid_token';
        }
        if (!(await scope.passwordResetTokens.consumeLocked(token.id))) return 'invalid_token';

        const passwordHash = await this.passwordHasher.hash(input.newPassword);
        await scope.users.updatePasswordHash(user.id, passwordHash);
        await scope.sessions.revokeActiveAuthenticatedByUserId(user.id);
        return 'completed';
      },
    });
  }

  private isAllowedOrigin(origin: Optional<string>): boolean {
    return origin === undefined || this.config.corsAllowedOrigins.includes(origin);
  }
}
