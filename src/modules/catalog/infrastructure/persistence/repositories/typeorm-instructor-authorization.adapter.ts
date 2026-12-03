import { EntityManager } from 'typeorm';

import { InstructorAuthorizationPort } from '../../../application/interfaces/catalog.ports';
import { UserEntity } from '../../../../identity/infrastructure/persistence/entities/user.entity';
import { TypeOrmAccessCapabilityRepository } from '../../../../identity/infrastructure/persistence/repositories/typeorm-access-capability.repository';

/** Locks the User before the capability, matching Identity grant and revoke serialization. */
export class TypeOrmInstructorAuthorizationAdapter implements InstructorAuthorizationPort {
  private readonly accessCapabilities: TypeOrmAccessCapabilityRepository;

  public constructor(private readonly entityManager: EntityManager) {
    this.accessCapabilities = new TypeOrmAccessCapabilityRepository(entityManager);
  }

  public async hasInstructorRight(actorId: string): Promise<boolean> {
    const user = await this.entityManager.getRepository(UserEntity).findOne({
      where: { id: actorId },
      lock: { mode: 'pessimistic_write' },
    });
    if (user === null) return false;
    return this.accessCapabilities.hasActiveLocked(actorId, 'instructor');
  }
}
