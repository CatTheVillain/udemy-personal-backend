import type { EntityManager } from 'typeorm';

import { TypeOrmAccessCapabilityRepository } from './repositories/typeorm-access-capability.repository';
import { TypeOrmUserRepository } from './repositories/typeorm-user.repository';

export type IdentityMediaStartGrantDecision = { kind: 'GRANTED' } | { kind: 'DENIED' };

export interface IdentityMediaStartGrantReader {
  /** Holds the actor User lock and any active instructor grant lock until transaction completion. */
  lockAndReadCurrentInstructorGrant(actorId: string): Promise<IdentityMediaStartGrantDecision>;
}

/** Binds the persisted instructor grant check to the caller's Media START transaction. */
export class IdentityMediaStartGrantReaderFactory {
  public forManager(manager: EntityManager): IdentityMediaStartGrantReader {
    requireActiveTransaction(manager);
    const users = new TypeOrmUserRepository(manager);
    const capabilities = new TypeOrmAccessCapabilityRepository(manager);

    return {
      lockAndReadCurrentInstructorGrant: async (actorId) => {
        requireActiveTransaction(manager);

        // Grant and revoke writers also lock the User first, serializing a missing grant.
        const [user] = await users.findLockedByIds([actorId]);
        if (user === undefined) return { kind: 'DENIED' };

        const grant = await capabilities.findActiveLocked(actorId, 'instructor');
        return { kind: grant === null ? 'DENIED' : 'GRANTED' };
      },
    };
  }
}

function requireActiveTransaction(manager: EntityManager): void {
  const runner = manager.queryRunner;
  if (runner === undefined || runner.isReleased || !runner.isTransactionActive) {
    throw new Error('Identity Media START grant read requires an active transaction manager.');
  }
}
