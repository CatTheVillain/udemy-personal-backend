import { AcquisitionRevocationConflict } from '../../domain/learning.errors';
import type {
  RevokeAcquisitionAccessInput,
  RevokeAcquisitionAccessResult,
} from '../contracts/revoke-acquisition.contracts';
import type { LearningTransactionPort } from '../interfaces/learning-transaction.port';

export class RevokeAcquisitionAccess {
  public constructor(private readonly transaction: LearningTransactionPort) {}

  /** Commits the first revocation and checks a replay against its durable provenance. */
  public async execute(
    input: RevokeAcquisitionAccessInput,
  ): Promise<RevokeAcquisitionAccessResult> {
    try {
      return await this.transaction.run(async ({ enrollmentRepository }) => {
        const { enrollment } = await enrollmentRepository.lockByAcquisitionId({
          acquisitionId: input.acquisitionId,
        });
        if (enrollment === null) return { enrollmentId: null, outcome: 'NOT_FOUND' };
        if (enrollment.status === 'ACTIVE') {
          await enrollmentRepository.revokeLocked(input);
          return { enrollmentId: enrollment.enrollmentId, outcome: 'REVOKED' };
        }
        if (
          enrollment.revokedAt !== input.revokedAt ||
          enrollment.revocationSourceOrderId !== input.sourceOrderId ||
          enrollment.revocationSourceEventId !== input.sourceEventId
        ) {
          throw new AcquisitionRevocationConflict();
        }
        return { enrollmentId: enrollment.enrollmentId, outcome: 'ALREADY_REVOKED' };
      });
    } catch (error: unknown) {
      if (error instanceof AcquisitionRevocationConflict) {
        return { enrollmentId: null, outcome: 'ACQUISITION_REVOCATION_CONFLICT' };
      }
      throw error;
    }
  }
}
